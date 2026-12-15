import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import * as jose from 'jose';
import {
  generateAgentCardSignature,
  verifyAgentCardSignature,
  canonicalizeAgentCard,
  CanonicalizationError,
  DEFAULT_ALLOWED_ALGORITHMS,
  MAX_AGENT_CARD_SIGNATURES,
  MAX_CANONICALIZATION_DEPTH,
} from '../src/signature.js';
import { AgentCard, AgentCardSignature } from '../src/index.js';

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

    it.each(['HS256', 'HS384', 'HS512'] as const)(
      'should reject symmetric %s signatures by default without calling retrievePublicKey',
      async (symmetricAlg) => {
        const octJwk: jose.JWK = {
          kty: 'oct',
          k: jose.base64url.encode(new Uint8Array(64).fill(7)),
        };
        const signer = generateAgentCardSignature(octJwk, {
          alg: symmetricAlg,
          kid: 'symmetric-key-1',
          typ: 'JOSE',
        });
        const signedCard = await signer(mockAgentCard);

        const symmetricKeyProvider = vi.fn(async () => octJwk);
        const verifier = verifyAgentCardSignature(symmetricKeyProvider);

        await expect(verifier(signedCard)).rejects.toThrow('No valid signatures found');
        expect(symmetricKeyProvider).not.toHaveBeenCalled();
      }
    );

    it('should reject unsecured alg "none" without calling retrievePublicKey', async () => {
      const card: AgentCard = {
        ...mockAgentCard,
        signatures: [
          {
            protected: jose.base64url.encode(
              new TextEncoder().encode(JSON.stringify({ alg: 'none', kid: 'key-1', typ: 'JOSE' }))
            ),
            signature: 'aa',
            header: undefined,
          },
        ],
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(card)).rejects.toThrow('No valid signatures found');
      expect(mockRetrieveKey).not.toHaveBeenCalled();
    });

    it.each(['RS256', 'PS256', 'EdDSA'] as const)(
      'should verify %s asymmetric signatures with default options',
      async (asymmetricAlg) => {
        const pair = await jose.generateKeyPair(asymmetricAlg);
        const signer = generateAgentCardSignature(pair.privateKey, {
          alg: asymmetricAlg,
          kid: `key-${asymmetricAlg}`,
          typ: 'JOSE',
        });
        const signedCard = await signer(mockAgentCard);

        const verifier = verifyAgentCardSignature(async () => pair.publicKey);
        await expect(verifier(signedCard)).resolves.not.toThrow();
      }
    );

    it('should enforce custom algorithms allowlist and skip key lookup for disallowed algorithms', async () => {
      const rsaPair = await jose.generateKeyPair('RS256');
      const rsaSigner = generateAgentCardSignature(rsaPair.privateKey, {
        alg: 'RS256',
        kid: 'rsa-key-1',
        typ: 'JOSE',
      });
      const rsaSignedCard = await rsaSigner(mockAgentCard);

      const rsaKeyProvider = vi.fn(async () => rsaPair.publicKey);
      const es256OnlyVerifier = verifyAgentCardSignature(rsaKeyProvider, {
        algorithms: ['ES256'],
      });

      await expect(es256OnlyVerifier(rsaSignedCard)).rejects.toThrow('No valid signatures found');
      expect(rsaKeyProvider).not.toHaveBeenCalled();

      const esSigner = generateAgentCardSignature(privateKey, {
        alg: 'ES256',
        kid: 'ec-key-1',
        typ: 'JOSE',
      });
      const esSignedCard = await esSigner(mockAgentCard);
      const ecOnlyVerifier = verifyAgentCardSignature(mockRetrieveKey, {
        algorithms: ['ES256'],
      });
      await expect(ecOnlyVerifier(esSignedCard)).resolves.not.toThrow();
    });

    it('should skip disallowed algorithm entries and verify a later allowed signature in multi-sig cards', async () => {
      const octJwk: jose.JWK = {
        kty: 'oct',
        k: jose.base64url.encode(new Uint8Array(32).fill(9)),
      };
      const hsSigner = generateAgentCardSignature(octJwk, {
        alg: 'HS256',
        kid: 'sym-key-1',
        typ: 'JOSE',
      });
      const esSigner = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'ec-key-1',
        typ: 'JOSE',
      });

      const multiSigCard = await esSigner(await hsSigner(mockAgentCard));
      const verifier = verifyAgentCardSignature(mockRetrieveKey);

      await expect(verifier(multiSigCard)).resolves.not.toThrow();
      expect(mockRetrieveKey).toHaveBeenCalledTimes(1);
      expect(mockRetrieveKey).toHaveBeenCalledWith('ec-key-1', undefined);
    });

    it('should snapshot caller-provided algorithms array at verifier creation time', async () => {
      const rsaPair = await jose.generateKeyPair('RS256');
      const rsaSigner = generateAgentCardSignature(rsaPair.privateKey, {
        alg: 'RS256',
        kid: 'rsa-key-1',
        typ: 'JOSE',
      });
      const rsaSignedCard = await rsaSigner(mockAgentCard);

      const algorithms = ['ES256'];
      const rsaKeyProvider = vi.fn(async () => rsaPair.publicKey);
      const verifier = verifyAgentCardSignature(rsaKeyProvider, { algorithms });
      algorithms.push('RS256');

      await expect(verifier(rsaSignedCard)).rejects.toThrow('No valid signatures found');
      expect(rsaKeyProvider).not.toHaveBeenCalled();
    });

    it('should accept a card at the default maximum signature count', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'valid-key',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);
      const invalidEntries = Array.from(
        { length: MAX_AGENT_CARD_SIGNATURES - 1 },
        (): AgentCardSignature => ({
          protected: 'invalid_value',
          signature: 'invalid_value',
          header: undefined,
        })
      );

      const cardAtLimit: AgentCard = {
        ...signedCard,
        signatures: [...invalidEntries, ...signedCard.signatures],
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(cardAtLimit)).resolves.not.toThrow();
    });

    it('should reject a card exceeding the default maximum signature count before canonicalization or key lookup', async () => {
      let deepParams: Record<string, unknown> = { x: 1 };
      for (let i = 0; i < 5000; i++) {
        deepParams = { a: deepParams };
      }

      const validHeader = jose.base64url.encode(
        new TextEncoder().encode(JSON.stringify({ alg: ALG, kid: 'k', typ: 'JOSE' }))
      );
      const cardPastLimit: AgentCard = {
        ...mockAgentCard,
        capabilities: {
          ...mockAgentCard.capabilities!,
          extensions: [
            {
              uri: 'urn:example:extension',
              description: 'Example',
              required: false,
              params: deepParams,
            },
          ],
        },
        signatures: Array.from(
          { length: MAX_AGENT_CARD_SIGNATURES + 1 },
          (): AgentCardSignature => ({
            protected: validHeader,
            signature: 'invalid',
            header: undefined,
          })
        ),
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(cardPastLimit)).rejects.toThrow(
        `exceeding the maximum allowed (${MAX_AGENT_CARD_SIGNATURES})`
      );
      expect(mockRetrieveKey).not.toHaveBeenCalled();
    });

    it('should enforce custom maxSignatures option', async () => {
      const signer = generateAgentCardSignature(privateKey, {
        alg: ALG,
        kid: 'valid-key',
        typ: 'JOSE',
      });
      const signedCard = await signer(mockAgentCard);
      const invalidEntry: AgentCardSignature = {
        protected: 'invalid_value',
        signature: 'invalid_value',
        header: undefined,
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey, { maxSignatures: 2 });

      await expect(
        verifier({ ...signedCard, signatures: [invalidEntry, ...signedCard.signatures] })
      ).resolves.not.toThrow();

      mockRetrieveKey.mockClear();
      await expect(
        verifier({
          ...signedCard,
          signatures: [invalidEntry, invalidEntry, ...signedCard.signatures],
        })
      ).rejects.toThrow('exceeding the maximum allowed (2)');
      expect(mockRetrieveKey).not.toHaveBeenCalled();
    });

    it('should reject non-string protected header fields and empty signatures without calling retrievePublicKey', async () => {
      const encodeHeader = (header: Record<string, unknown>) =>
        jose.base64url.encode(new TextEncoder().encode(JSON.stringify(header)));

      const card: AgentCard = {
        ...mockAgentCard,
        signatures: [
          {
            protected: encodeHeader({ alg: ALG, kid: 12345, typ: 'JOSE' }),
            signature: 'aa',
            header: undefined,
          },
          {
            protected: encodeHeader({ alg: ALG, kid: 'k1', typ: true }),
            signature: 'aa',
            header: undefined,
          },
          {
            protected: encodeHeader({ alg: [ALG], kid: 'k1', typ: 'JOSE' }),
            signature: 'aa',
            header: undefined,
          },
          {
            protected: encodeHeader({ alg: ALG, kid: 'k1', typ: 'JOSE', jku: ['https://evil'] }),
            signature: 'aa',
            header: undefined,
          },
          {
            protected: encodeHeader({ alg: ALG, kid: 'k1', typ: 'JOSE' }),
            signature: '',
            header: undefined,
          },
        ],
      };

      const verifier = verifyAgentCardSignature(mockRetrieveKey);
      await expect(verifier(card)).rejects.toThrow('No valid signatures found');
      expect(mockRetrieveKey).not.toHaveBeenCalled();
    });

    it('should validate options eagerly when creating a verifier', () => {
      expect(DEFAULT_ALLOWED_ALGORITHMS).not.toContain('HS256');
      expect(DEFAULT_ALLOWED_ALGORITHMS).not.toContain('none');

      expect(() => verifyAgentCardSignature(mockRetrieveKey, { algorithms: [] })).toThrow(
        RangeError
      );
      expect(() => verifyAgentCardSignature(mockRetrieveKey, { algorithms: ['none'] })).toThrow(
        RangeError
      );
      expect(() => verifyAgentCardSignature(mockRetrieveKey, { algorithms: ['NONE'] })).toThrow(
        RangeError
      );
      expect(() => verifyAgentCardSignature(mockRetrieveKey, { algorithms: [''] })).toThrow(
        TypeError
      );
      expect(() => verifyAgentCardSignature(mockRetrieveKey, { maxSignatures: 0 })).toThrow(
        RangeError
      );
      expect(() => verifyAgentCardSignature(mockRetrieveKey, { maxSignatures: -3 })).toThrow(
        RangeError
      );
      expect(() => verifyAgentCardSignature(mockRetrieveKey, { maxSignatures: 1.5 })).toThrow(
        RangeError
      );
      expect(() =>
        verifyAgentCardSignature(mockRetrieveKey, { maxSignatures: Number.NaN })
      ).toThrow(RangeError);
      expect(() =>
        verifyAgentCardSignature(mockRetrieveKey, { maxSignatures: Number.POSITIVE_INFINITY })
      ).toThrow(RangeError);
    });
  });
});
