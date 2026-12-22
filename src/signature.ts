/**
 * Agent Card signing and verification utilities. Uses JWS over a JCS
 * (RFC 8785) canonicalization of the card, backed by the `jose` library.
 */

import * as jose from 'jose';
import { AgentCard, AgentCardSignature } from './index.js';

/**
 * Maximum object or array nesting accepted while canonicalizing a card.
 *
 * Deep enough that a real Agent Card does not reach it, shallow enough that
 * the walk cannot exhaust the stack. `AgentExtension.params` is an arbitrary
 * struct, so a card from the network can nest without a schema limit. This
 * matches the Python SDK.
 */
export const MAX_CANONICALIZATION_DEPTH = 128;

/** Raised when a card has no canonical form, including when it nests too deep. */
export class CanonicalizationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanonicalizationError';
  }
}

function isContainer(value: unknown): boolean {
  return value !== null && typeof value === 'object';
}

function assertNestingDepth(value: unknown, depth: number): void {
  if (isContainer(value) && depth > MAX_CANONICALIZATION_DEPTH) {
    throw new CanonicalizationError(
      `nesting exceeds the maximum depth of ${MAX_CANONICALIZATION_DEPTH}`
    );
  }
}

/** Signs an agent card and returns the card with signatures attached. */
export type AgentCardSignatureGenerator = (agentCard: AgentCard) => Promise<AgentCard>;

/**
 * Creates an {@link AgentCardSignatureGenerator} that signs an agent card
 * using JWS (Flattened JSON Serialization) with the provided private key.
 * The payload is produced by {@link canonicalizeAgentCard}, which excludes
 * the `signatures` field. The `protectedHeader` MUST include `alg`, `kid`,
 * `typ`.
 *
 * @example
 * ```ts
 * const signer = generateAgentCardSignature(privateKey, {
 *   alg: 'ES256',
 *   kid: 'my-key-id',
 *   typ: 'JOSE',
 * });
 * const signedCard = await signer(agentCard);
 * ```
 */
export function generateAgentCardSignature(
  privateKey: jose.CryptoKey | jose.KeyObject | jose.JWK,
  protectedHeader: jose.JWSHeaderParameters,
  header?: jose.JWSHeaderParameters
): AgentCardSignatureGenerator {
  return async (agentCard: AgentCard): Promise<AgentCard> => {
    const canonicalPayload = canonicalizeAgentCard(agentCard);

    const signBuilder = new jose.FlattenedSign(
      new TextEncoder().encode(canonicalPayload)
    ).setProtectedHeader(protectedHeader);

    if (header) {
      signBuilder.setUnprotectedHeader(header);
    }

    const jws = await signBuilder.sign(privateKey);

    const agentCardSignature: AgentCardSignature = {
      protected: jws.protected!,
      signature: jws.signature,
      header: jws.header,
    };

    return {
      ...agentCard,
      signatures: [...(agentCard.signatures ?? []), agentCardSignature],
    };
  };
}

/**
 * Maximum number of signature entries accepted on an Agent Card by default.
 *
 * High enough for multi-signature setups (such as key rotation or co-signing)
 * while preventing an untrusted card from triggering unbounded key lookups
 * and signature verifications.
 */
export const MAX_AGENT_CARD_SIGNATURES = 16;

/**
 * Default JWS `alg` header values permitted by {@link verifyAgentCardSignature}.
 *
 * Restricted to asymmetric public-key JWS algorithms supported by `jose` so
 * symmetric MAC algorithms (`HS256`, `HS384`, `HS512`) cannot be accepted
 * when verifying cards against a public key provider.
 */
export const DEFAULT_ALLOWED_ALGORITHMS: readonly string[] = Object.freeze([
  'ES256',
  'ES384',
  'ES512',
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'EdDSA',
  'Ed25519',
  'ML-DSA-44',
  'ML-DSA-65',
  'ML-DSA-87',
]);

const DEFAULT_ALLOWED_ALGORITHMS_LIST = [...DEFAULT_ALLOWED_ALGORITHMS];
const DEFAULT_ALLOWED_ALGORITHMS_SET: ReadonlySet<string> = new Set(DEFAULT_ALLOWED_ALGORITHMS);

/** Options for {@link verifyAgentCardSignature}. */
export interface VerifyAgentCardSignatureOptions {
  /**
   * JWS `alg` header values permitted when verifying signatures.
   *
   * Defaults to {@link DEFAULT_ALLOWED_ALGORITHMS}.
   */
  algorithms?: readonly string[];

  /**
   * Maximum number of entries allowed in `agentCard.signatures`.
   *
   * Cards carrying more entries than this bound are rejected before
   * canonicalization or key lookup. Defaults to
   * {@link MAX_AGENT_CARD_SIGNATURES}.
   */
  maxSignatures?: number;
}

function resolveAllowedAlgorithms(algorithms?: readonly string[]): {
  list: string[];
  set: ReadonlySet<string>;
} {
  if (algorithms === undefined) {
    return { list: DEFAULT_ALLOWED_ALGORITHMS_LIST, set: DEFAULT_ALLOWED_ALGORITHMS_SET };
  }
  if (!Array.isArray(algorithms) || algorithms.length === 0) {
    throw new RangeError('algorithms must be a non-empty array of JWS algorithm names.');
  }
  const set = new Set<string>();
  for (const alg of algorithms) {
    if (typeof alg !== 'string' || alg.length === 0) {
      throw new TypeError('algorithms entries must be non-empty strings.');
    }
    if (alg.toLowerCase() === 'none') {
      throw new RangeError('Unsecured JWS algorithm "none" is not allowed.');
    }
    set.add(alg);
  }
  return { list: [...set], set };
}

function resolveMaxSignatures(maxSignatures?: number): number {
  if (maxSignatures === undefined) {
    return MAX_AGENT_CARD_SIGNATURES;
  }
  if (typeof maxSignatures !== 'number' || !Number.isInteger(maxSignatures) || maxSignatures < 1) {
    throw new RangeError('maxSignatures must be a positive integer.');
  }
  return maxSignatures;
}

/** Verifies an agent card's signatures, throwing if none are valid. */
export type AgentCardSignatureVerifier = (agentCard: AgentCard) => Promise<void>;

/**
 * Creates an {@link AgentCardSignatureVerifier} that succeeds if at least
 * one signature on the card verifies against a key returned by
 * `retrievePublicKey(kid, jku)`.
 *
 * By default, only asymmetric JWS algorithms in
 * {@link DEFAULT_ALLOWED_ALGORITHMS} are accepted and cards with more than
 * {@link MAX_AGENT_CARD_SIGNATURES} entries are rejected before key lookup.
 * Both defaults can be configured via `options`.
 *
 * Because `kid` and `jku` come from the untrusted card's protected header,
 * `retrievePublicKey` should validate `jku` against a trusted HTTPS origin
 * for the expected provider, or resolve keys from a trusted key store
 * (per A2A spec §8.4.3).
 *
 * Note that the payload is normalized by {@link canonicalizeAgentCard}, so
 * fields outside the v1.0 schema are not covered by the signature and a
 * successful verification says nothing about them.
 *
 * @example
 * ```ts
 * const verifier = verifyAgentCardSignature(async (kid, jku) => {
 *   return await fetchPublicKey(kid, jku);
 * });
 * await verifier(agentCard); // throws if no valid signature
 * ```
 */
export function verifyAgentCardSignature(
  retrievePublicKey: (
    kid: string,
    jku?: string
  ) => Promise<jose.CryptoKey | jose.KeyObject | jose.JWK>,
  options?: VerifyAgentCardSignatureOptions
): AgentCardSignatureVerifier {
  const { list: allowedAlgorithmsList, set: allowedAlgorithms } = resolveAllowedAlgorithms(
    options?.algorithms
  );
  const maxSignatures = resolveMaxSignatures(options?.maxSignatures);

  return async (agentCard: AgentCard): Promise<void> => {
    if (!agentCard.signatures?.length) {
      throw new Error('No signatures found on agent card to verify.');
    }

    if (agentCard.signatures.length > maxSignatures) {
      throw new Error(
        `Agent card has ${agentCard.signatures.length} signatures, exceeding the maximum allowed (${maxSignatures}).`
      );
    }

    let canonicalPayload: string;
    try {
      canonicalPayload = canonicalizeAgentCard(agentCard);
    } catch (error) {
      if (error instanceof CanonicalizationError) {
        throw new Error('Agent card cannot be canonicalized for verification', { cause: error });
      }
      throw error;
    }
    const payloadBytes = new TextEncoder().encode(canonicalPayload);
    const encodedPayload = jose.base64url.encode(payloadBytes);

    for (const signatureEntry of agentCard.signatures) {
      try {
        if (
          !signatureEntry ||
          typeof signatureEntry.signature !== 'string' ||
          !signatureEntry.signature
        ) {
          throw new Error('Missing required signature field');
        }

        const protectedHeader = jose.decodeProtectedHeader(signatureEntry);
        if (
          typeof protectedHeader.kid !== 'string' ||
          !protectedHeader.kid ||
          typeof protectedHeader.typ !== 'string' ||
          !protectedHeader.typ ||
          typeof protectedHeader.alg !== 'string' ||
          !protectedHeader.alg
        ) {
          throw new Error('Missing required header parameters (kid, typ, alg)');
        }
        if (protectedHeader.jku !== undefined && typeof protectedHeader.jku !== 'string') {
          throw new Error('Invalid header parameter: jku must be a string');
        }
        if (!allowedAlgorithms.has(protectedHeader.alg)) {
          throw new Error(`Signature algorithm "${protectedHeader.alg}" is not allowed`);
        }

        const publicKey = await retrievePublicKey(protectedHeader.kid, protectedHeader.jku);
        const jws: jose.FlattenedJWS = {
          payload: encodedPayload,
          protected: signatureEntry.protected,
          signature: signatureEntry.signature,
          header: signatureEntry.header as jose.JWSHeaderParameters,
        };

        await jose.flattenedVerify(jws, publicKey, { algorithms: allowedAlgorithmsList });
        return;
      } catch (error) {
        console.debug('Signature verification on entry was not successful:', signatureEntry, error);
      }
    }

    throw new Error('No valid signatures found on agent card.');
  };
}

/**
 * Recursively strips empty values (empty strings, null, undefined, empty
 * arrays, empty objects) from `d` in preparation for JCS canonicalization.
 */
function cleanEmpty(d: unknown, depth = 1): unknown {
  assertNestingDepth(d, depth);

  if (d === '' || d === null || d === undefined) {
    return null;
  }

  if (Array.isArray(d)) {
    const cleanedList = d.map((v) => cleanEmpty(v, depth + 1)).filter((v) => v !== null);
    return cleanedList.length > 0 ? cleanedList : null;
  }

  if (typeof d === 'object') {
    if (d instanceof Date) return d.toISOString();
    const cleanedDict: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(d as Record<string, unknown>)) {
      const cleanedValue = cleanEmpty(v, depth + 1);
      if (cleanedValue !== null) {
        cleanedDict[key] = cleanedValue;
      }
    }
    return Object.keys(cleanedDict).length > 0 ? cleanedDict : null;
  }

  return d;
}

/**
 * JCS canonicalization (RFC 8785): sorts object keys recursively and
 * serializes to a deterministic JSON string.
 */
function jcsStringify(value: unknown, depth = 1): string {
  assertNestingDepth(value, depth);

  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    return '[' + value.map((item) => jcsStringify(item, depth + 1)).join(',') + ']';
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${jcsStringify(record[key], depth + 1)}`);

  return '{' + parts.join(',') + '}';
}

/**
 * Canonicalizes an agent card for signing / verification, per spec §8.4.1.
 *
 * The card is first round-tripped through `AgentCard.fromJSON` /
 * `AgentCard.toJSON`, which drops fields outside the v1.0 schema and omits
 * fields whose value equals the protobuf default (the JS equivalent of the
 * Python SDK's `MessageToDict`). The `signatures` field is then excluded to
 * avoid a circular dependency, and the result is serialized with JCS
 * (RFC 8785).
 *
 * Both the signing and the verification path MUST go through this function.
 *
 * Passing a card that still carries `signatures` is fine; they are stripped
 * here.
 */
export function canonicalizeAgentCard(
  agentCard: AgentCard | Omit<AgentCard, 'signatures'>
): string {
  const normalized = AgentCard.toJSON(AgentCard.fromJSON(agentCard)) as Record<string, unknown>;
  delete normalized.signatures;

  const cleaned = cleanEmpty(normalized);
  if (!cleaned) {
    return '{}';
  }
  return jcsStringify(cleaned);
}
