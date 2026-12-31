import type { JWK } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  canonicalizeAgentCard,
  generateAgentCardSignature,
  verifyAgentCardSignature,
} from '../src/signature.js';
import { AgentCard } from '../src/index.js';
import fixture from './fixtures/ml_dsa_signing_vectors.json' with { type: 'json' };

/**
 * Agent Card signatures with ML-DSA (FIPS 204), as JWS with `AKP` keys (RFC 9964). The vectors were signed
 * outside this SDK. The file is imported rather than read from disk, so it also loads under workerd.
 */
interface MlDsaVectors {
  canonical_utf8_hex: string;
  test_keys: { jwk: JWK & { kid: string; alg: string } }[];
  vectors: { id: string; disposition: string; description: string; served_card: AgentCard }[];
}

const { canonical_utf8_hex, test_keys, vectors } = fixture as unknown as MlDsaVectors;
const NOT_VERIFIED = 'No valid signatures found on agent card.';

const privateJwk = (alg: string): JWK => test_keys.find(({ jwk }) => jwk.alg === alg)!.jwk;
const publicJwk = (alg: string): JWK => {
  const jwk = { ...privateJwk(alg) };
  delete jwk.priv;
  delete jwk.d;
  return jwk;
};
const servedCard = (id: string): AgentCard => vectors.find((v) => v.id === id)!.served_card;

/** Verifies against a key set holding only the keys of the given algorithms. */
const verifyWith = (...algs: string[]) =>
  verifyAgentCardSignature(async (kid) => {
    const jwk = algs.map(publicJwk).find((key) => key.kid === kid);
    if (!jwk) {
      throw new Error(`unknown kid ${kid}`);
    }
    return jwk;
  });

/** Node.js has ML-DSA in Web Crypto from 24.7; the SDK also supports runtimes without it. */
async function supportsMlDsa(): Promise<boolean> {
  try {
    const { kty, alg, pub } = publicJwk('ML-DSA-44');
    await crypto.subtle.importKey('jwk', { kty, alg, pub } as JsonWebKey, 'ML-DSA-44', false, [
      'verify',
    ]);
    return true;
  } catch (error) {
    if ((error as Error).name === 'NotSupportedError') {
      return false;
    }
    throw error;
  }
}

const mlDsa = await supportsMlDsa();

describe('ML-DSA Agent Card signatures', () => {
  it.each(vectors)('$id canonicalizes to the recorded bytes', ({ served_card }) => {
    const bytes = new TextEncoder().encode(canonicalizeAgentCard(served_card));
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    expect(hex).toBe(canonical_utf8_hex);
  });

  it('verifies a card with both signatures when only the ES256 key is known', async () => {
    await expect(verifyWith('ES256')(servedCard('es256-and-ml-dsa-44'))).resolves.toBeUndefined();
  });

  describe.skipIf(!mlDsa)('on a runtime with ML-DSA', () => {
    it.each([
      ['ml-dsa-44', 'ML-DSA-44'],
      ['ml-dsa-65', 'ML-DSA-65'],
      ['es256-and-ml-dsa-44', 'ML-DSA-44'],
    ])('%s verifies with the %s key', async (id, alg) => {
      await expect(verifyWith(alg)(servedCard(id))).resolves.toBeUndefined();
    });

    it.each(vectors.filter((v) => v.disposition === 'MUST-REJECT'))(
      'rejects $id: $description',
      async ({ served_card }) => {
        // The key is returned for any kid, so the signature check itself has to refuse the card.
        const verify = verifyAgentCardSignature(async () => publicJwk('ML-DSA-44'));
        await expect(verify(served_card)).rejects.toThrow(NOT_VERIFIED);
      }
    );

    it.each(['ML-DSA-44', 'ML-DSA-65'])('rejects a changed %s card', async (alg) => {
      const card = servedCard(alg.toLowerCase());
      const [entry] = card.signatures;
      const verify = verifyWith(alg);

      await expect(verify({ ...card, version: '1.0.1' })).rejects.toThrow(NOT_VERIFIED);
      await expect(
        verify({ ...card, signatures: [{ ...entry, signature: entry.signature.slice(0, -4) }] })
      ).rejects.toThrow(NOT_VERIFIED);
    });

    it.each(['ML-DSA-44', 'ML-DSA-65'])('signs with %s and verifies', async (alg) => {
      const unsigned: AgentCard = { ...servedCard('ml-dsa-44'), signatures: [] };
      const header = { alg, kid: privateJwk(alg).kid, typ: 'JOSE' };
      const signed = await generateAgentCardSignature(privateJwk(alg), header)(unsigned);
      await expect(verifyWith(alg)(signed)).resolves.toBeUndefined();

      const otherKey = await crypto.subtle.generateKey(alg, false, ['sign', 'verify']);
      const verify = verifyAgentCardSignature(async () => (otherKey as CryptoKeyPair).publicKey);
      await expect(verify(signed)).rejects.toThrow(NOT_VERIFIED);
    });
  });
});
