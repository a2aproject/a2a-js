import type { JWK } from 'jose';
import { describe, expect, it } from 'vitest';
import { canonicalizeAgentCard, verifyAgentCardSignature } from '../src/signature.js';
import { AgentCard } from '../src/index.js';
import vectors from './fixtures/signing_interop_vectors.json' with { type: 'json' };

/**
 * Cross-SDK Agent Card signature vectors (A2A specification section 8.4), the same file a2a-python and
 * a2a-dotnet test against: one card signed by a2a-python, @a2a-js/sdk, a2a-go and an independent reference
 * signer, and the same card edited after signing. The test key is published, and its private half is derived
 * from the phrase in the file. The file is imported rather than read from disk, so the vectors run under
 * workerd too (npm run test:edge).
 */
interface InteropVectors {
  test_key: { kid: string; jwk: JWK };
  vectors: {
    id: string;
    disposition: string;
    served_card: AgentCard;
    canonical_utf8_hex: string;
  }[];
}

const corpus = vectors as unknown as InteropVectors;

const verify = verifyAgentCardSignature(async (kid) => {
  if (kid !== corpus.test_key.kid) {
    throw new Error(`unknown kid ${kid}`);
  }
  return corpus.test_key.jwk;
});

const accepted = corpus.vectors.filter((v) => v.disposition === 'MUST-ACCEPT');
const rejected = corpus.vectors.filter((v) => v.disposition === 'MUST-REJECT');

describe('cross-SDK Agent Card signature vectors', () => {
  it('holds four cards to accept and one to reject', () => {
    expect(accepted).toHaveLength(4);
    expect(rejected).toHaveLength(1);
  });

  for (const v of accepted) {
    it(`${v.id} verifies as served and canonicalizes to the corpus bytes`, async () => {
      await expect(verify(v.served_card)).resolves.toBeUndefined();
      expect(Buffer.from(canonicalizeAgentCard(v.served_card), 'utf8').toString('hex')).toBe(
        v.canonical_utf8_hex
      );
    });
  }

  for (const v of rejected) {
    it(`${v.id}, edited after signing, does not verify`, async () => {
      await expect(verify(v.served_card)).rejects.toThrow(
        'No valid signatures found on agent card.'
      );
    });
  }
});
