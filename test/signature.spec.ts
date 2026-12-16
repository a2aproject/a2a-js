import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import * as jose from 'jose';
import {
  generateAgentCardSignature,
  verifyAgentCardSignature,
  canonicalizeAgentCard,
  CanonicalizationError,
  MAX_CANONICALIZATION_DEPTH,
} from '../src/signature.js';
import { AgentCard } from '../src/index.js';

let mockAgentCard: AgentCard;
let privateKey: jose.CryptoKey;
let publicKey: jose.CryptoKey;
const ALG = 'ES256';

describe('Agent Card Signature', () => {
  beforeAll(async () => {
    const keys = await jose.generateKeyPair(ALG, { extractable: true });
    privateKey = keys.privateKey;
    publicKey = keys.publicKey;
  });

  beforeEach(() => {
    mockAgentCard = {
      name: 'Test Agent',
      description: 'An agent for testing purposes',
      version: '1.0.0',
      capabilities: {
        streaming: true,
        pushNotifications: true,
        extensions: [],
      },
      supportedInterfaces: [
        {
          url: 'http://localhost:8080',
          protocolBinding: 'JSONRPC',
          tenant: '',
          protocolVersion: '1.0',
        },
      ],
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      skills: [],
      provider: { organization: 'Test', url: '' },
      securitySchemes: {},
      securityRequirements: [],
      signatures: [],
    };
  });

  describe('canonicalizeAgentCard', () => {
    it('should remove empty values and sort keys recursively (JCS)', () => {
      const input = {
        name: 'Example Agent',
        description: '',
        capabilities: {
          streaming: false,
          pushNotifications: false,
          extensions: [],
        },
        skills: [],
        defaultInputModes: [],
        defaultOutputModes: [],
        version: '1.0.0',
        supportedInterfaces: [],
        provider: { organization: '', url: '' },
        securitySchemes: {},
        securityRequirements: [],
      } as Omit<AgentCard, 'signatures'>;

      const result = canonicalizeAgentCard(input);
      const parsed = JSON.parse(result);

      expect(parsed.description).toBeUndefined();
      expect(parsed.skills).toBeUndefined();
      expect(parsed.defaultInputModes).toBeUndefined();

      expect(parsed.name).toBe('Example Agent');
      expect(parsed.version).toBe('1.0.0');

      const keys = Object.keys(parsed);
      const sortedKeys = [...keys].sort();
      expect(keys).toEqual(sortedKeys);
    });

    it('should produce deterministic output regardless of key order', () => {
      const card1 = { name: 'Agent', version: '1.0', capabilities: { streaming: true } };
      const card2 = { capabilities: { streaming: true }, version: '1.0', name: 'Agent' };

      expect(canonicalizeAgentCard(card1 as any)).toBe(canonicalizeAgentCard(card2 as any));
    });

    it('should omit fields set to their protobuf default value', () => {
      mockAgentCard.capabilities!.extensions = [
        {
          uri: 'urn:example:extension',
          description: 'Example',
          required: false,
          params: undefined,
        },
      ];

      const parsed = JSON.parse(canonicalizeAgentCard(mockAgentCard));

      // `required` is a plain proto3 bool, so `false` is the default and must
      // not appear in the canonical form (spec 8.4.1).
      expect(parsed.capabilities.extensions[0]).toEqual({
        uri: 'urn:example:extension',
        description: 'Example',
      });
    });

    it('should exclude signatures whether or not the caller stripped them', () => {
      const { signatures: _, ...cardWithoutSignatures } = mockAgentCard;
      void _;

      const withSignatures = canonicalizeAgentCard({
        ...mockAgentCard,
        signatures: [{ protected: 'p', signature: 's', header: undefined }],
      });

      expect(JSON.parse(withSignatures).signatures).toBeUndefined();
      expect(withSignatures).toBe(canonicalizeAgentCard(cardWithoutSignatures));
    });

    it('should ignore fields outside the v1.0 schema', () => {
      const cardWithExtraFields = {
        ...mockAgentCard,
        url: 'http://localhost:8080',
        preferredTransport: 'JSONRPC',
        protocolVersion: '0.3',
      } as AgentCard;

      expect(canonicalizeAgentCard(cardWithExtraFields)).toBe(canonicalizeAgentCard(mockAgentCard));
    });

    it('should produce identical canonical payloads for plain JSON and AgentCard instance with securitySchemes (issue #663)', () => {
      const cardWithSecurity = {
        ...mockAgentCard,
        securitySchemes: {
          oidc: {
            openIdConnectSecurityScheme: {
              openIdConnectUrl: 'https://auth.example.com/.well-known/openid-configuration',
            },
          },
          oauth: {
            oauth2SecurityScheme: {
              description: 'OAuth2 auth',
              oauth2MetadataUrl: 'https://auth.example.com/.well-known/oauth-authorization-server',
              flows: {
                authorizationCode: {
                  authorizationUrl: 'https://auth.example.com/oauth/authorize',
                  tokenUrl: 'https://auth.example.com/oauth/token',
                  scopes: { 'read:data': 'Read data' },
                },
              },
            },
          },
          apiKey: {
            apiKeySecurityScheme: {
              name: 'X-API-Key',
              location: 'header',
            },
          },
        },
      };

      const fromPlain = canonicalizeAgentCard(cardWithSecurity as any);
      const fromInstance = canonicalizeAgentCard(AgentCard.fromJSON(cardWithSecurity));

      expect(fromPlain).toBe(fromInstance);
      expect(fromPlain.includes('securitySchemes')).toBe(true);
      expect(fromInstance.includes('securitySchemes')).toBe(true);
      expect(fromInstance.includes('openIdConnectSecurityScheme')).toBe(true);
      expect(fromInstance.includes('oauth2SecurityScheme')).toBe(true);
      expect(fromInstance.includes('apiKeySecurityScheme')).toBe(true);
    });

    // cleanEmpty starts at the card. params is the fifth container: the card,
    // capabilities, the extensions array, the extension object, then params.
    // nest(n) adds n wrappers around a leaf object, so the leaf sits at depth
    // 5 + n. Depth 128 is still accepted. Depth 129 is the first rejection.
    const containersBeforeParamsLeaf = 5;

    function nest(wrappers: number): { [key: string]: any } {
      let value: { [key: string]: any } = { x: 1 };
      for (let i = 0; i < wrappers; i++) {
        value = { a: value };
      }
      return value;
    }

    function cardWithParams(params: { [key: string]: any }): AgentCard {
      return {
        ...mockAgentCard,
        capabilities: {
          ...mockAgentCard.capabilities!,
          extensions: [
            {
              uri: 'urn:example:extension',
              description: 'Example',
              required: false,
              params,
            },
          ],
        },
      };
    }

    it('should accept extension params at the nesting limit', () => {
      const card = cardWithParams(nest(MAX_CANONICALIZATION_DEPTH - containersBeforeParamsLeaf));
      const parsed = JSON.parse(canonicalizeAgentCard(card));
      expect(parsed.capabilities.extensions[0].params).toBeDefined();
    });

    it('should reject extension params one level past the nesting limit', () => {
      const card = cardWithParams(
        nest(MAX_CANONICALIZATION_DEPTH - containersBeforeParamsLeaf + 1)
      );
      expect(() => canonicalizeAgentCard(card)).toThrow(CanonicalizationError);
    });

    it('should reject a very deep params object instead of walking it', () => {
      const card = cardWithParams(nest(5000));
      expect(() => canonicalizeAgentCard(card)).toThrow(CanonicalizationError);
    });

    it('should reject a very deep array inside extension params', () => {
      let value: unknown = [1];
      for (let i = 0; i < 5000; i++) {
        value = [value];
      }
      const card = cardWithParams({ items: value });
      expect(() => canonicalizeAgentCard(card)).toThrow(CanonicalizationError);
    });
  });

  describe('generateAgentCardSignature', () => {
    it('should add a signature to the agent card', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });

      const signedCard = await signer(mockAgentCard);

      expect(signedCard.signatures).toBeDefined();
      expect(signedCard.signatures).toHaveLength(1);

      const sig = signedCard.signatures[0];
      expect(sig.protected).toBeDefined();
      expect(sig.signature).toBeDefined();

      const decodedHeader = jose.decodeProtectedHeader(sig);
      expect(decodedHeader.kid).toBe('test-key-1');
      expect(decodedHeader.alg).toBe(ALG);
    });

    it('should append signatures if one already exists', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'key-1',
        typ: 'JOSE',
      });

      const signed1 = await signer(mockAgentCard);
      const signed2 = await signer(signed1);
      expect(signed2.signatures).toHaveLength(2);
      expect(mockAgentCard.signatures).toHaveLength(0);
    });
  });

  describe('verifyAgentCardSignature', () => {
    const mockRetrieveKey = vi.fn();

    beforeEach(() => {
      mockRetrieveKey.mockReset();
      mockRetrieveKey.mockImplementation(async () => publicKey);
    });

    it('should reject a card whose extension params nest past the limit', async () => {
      let params: { [key: string]: any } = { x: 1 };
      for (let i = 0; i < 5000; i++) {
        params = { a: params };
      }
      const card: AgentCard = {
        ...mockAgentCard,
        capabilities: {
          ...mockAgentCard.capabilities!,
          extensions: [
            {
              uri: 'urn:example:extension',
              description: 'Example',
              required: false,
              params,
            },
          ],
        },
        signatures: [{ protected: 'e30', signature: 'aa', header: undefined }],
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(card)).rejects.toThrow(
        'Agent card cannot be canonicalized for verification'
      );
      expect(mockRetrieveKey).not.toHaveBeenCalled();
    });

    it('should successfully verify a valid signature', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(signedCard)).resolves.not.toThrow();

      expect(mockRetrieveKey).toHaveBeenCalledWith('test-key-1', undefined);
    });

    it('should fail if the payload has been tampered with', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);

      const modifiedAgentCard = { ...signedCard, name: 'Modified Agent Name' };
      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(modifiedAgentCard)).rejects.toThrow('No valid signatures found');
    });

    it('should fail if the signature is invalid/malformed', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);

      (signedCard.signatures as any)[0].signature = 'invalid_signature_string';
      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(signedCard)).rejects.toThrow('No valid signatures found');
    });

    it('should throw if no signatures are present', async () => {
      mockAgentCard.signatures = [];
      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(mockAgentCard)).rejects.toThrow('No signatures found');
    });

    it('should pass if at least one signature is valid (multi-sig)', async () => {
      mockAgentCard.signatures = [
        {
          protected: 'invalid_value',
          signature: 'invalid_value',
          header: undefined,
        },
      ];

      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(signedCard)).resolves.not.toThrow();
    });

    it('should verify cards with non-schema fields (cross-implementation compat)', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);

      // Simulates backward-compat fields injected by another SDK (e.g. Python v0.3 compat).
      const cardWithExtraFields = {
        ...signedCard,
        url: 'http://localhost:8080',
        preferredTransport: 'JSONRPC',
        protocolVersion: '0.3',
        supportsAuthenticatedExtendedCard: false,
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(cardWithExtraFields as AgentCard)).resolves.not.toThrow();
    });

    // Regression test: the signer canonicalized the card as supplied while the
    // verifier canonicalized the proto-normalized card, so a card carrying an
    // explicit protobuf default was rejected by its own verifier.
    it('should verify a card carrying explicit protobuf default values', async () => {
      mockAgentCard.capabilities!.extensions = [
        {
          uri: 'urn:example:extension',
          description: 'Example',
          required: false,
          params: undefined,
        },
      ];

      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(signedCard)).resolves.not.toThrow();
    });

    it('should verify a card signed with non-schema fields present', async () => {
      const cardWithExtraFields = {
        ...mockAgentCard,
        url: 'http://localhost:8080',
        preferredTransport: 'JSONRPC',
        protocolVersion: '0.3',
      } as AgentCard;

      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const signedCard = await signer(cardWithExtraFields);

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      // Valid with the extra fields still attached...
      await expect(verifier(signedCard)).resolves.not.toThrow();
      // ...and still valid once a peer drops them.
      await expect(
        verifier({ ...mockAgentCard, signatures: signedCard.signatures })
      ).resolves.not.toThrow();
    });

    it('should pass jku to retrievePublicKey when present in header', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
        jku: 'https://example.com/.well-known/jwks.json',
      });
      const signedCard = await signer(mockAgentCard);

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await verifier(signedCard);

      expect(mockRetrieveKey).toHaveBeenCalledWith(
        'test-key-1',
        'https://example.com/.well-known/jwks.json'
      );
    });

    it('should verify signatures across different input forms (plain vs instance) with securitySchemes (issue #663)', async () => {
      const cardWithSecurity = {
        ...mockAgentCard,
        securitySchemes: {
          oidc: {
            openIdConnectSecurityScheme: {
              openIdConnectUrl: 'https://auth.example.com/.well-known/openid-configuration',
            },
          },
        },
      };

      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'test-key-1',
        typ: 'JOSE',
      });
      const verifier = verifyAgentCardSignature(mockRetrieveKey);

      // 1) Sign as AgentCard instance -> verify as plain JSON
      const instanceCard = AgentCard.fromJSON(cardWithSecurity);
      const signedInstance = await signer(instanceCard);
      const plainSigned = AgentCard.toJSON(signedInstance) as AgentCard;
      await expect(verifier(plainSigned)).resolves.not.toThrow();

      // 2) Sign as plain JSON -> verify as AgentCard instance
      const signedPlain = await signer(cardWithSecurity as any);
      const instanceFromPlain = AgentCard.fromJSON(signedPlain);
      await expect(verifier(instanceFromPlain)).resolves.not.toThrow();
    });
  });
});
