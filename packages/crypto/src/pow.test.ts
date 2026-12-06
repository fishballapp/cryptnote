import { describe, expect, it } from 'vitest';
import { computeDifficulty, hasLeadingZeroBits, POW_CONFIG, solvePow, verifyPow } from './pow.ts';

const SAMPLE_NONCE = '0123456789abcdef0123456789abcdef';

describe('Proof of Work', () => {
  it('ramps difficulty up across recent write-volume thresholds', () => {
    expect(computeDifficulty(0)).toBe(POW_CONFIG.minDifficulty);
    expect(computeDifficulty(POW_CONFIG.quietThreshold - 1)).toBe(POW_CONFIG.minDifficulty);
    expect(computeDifficulty(POW_CONFIG.quietThreshold)).toBe(POW_CONFIG.defaultDifficulty);
    expect(computeDifficulty(POW_CONFIG.busyThreshold - 1)).toBe(POW_CONFIG.defaultDifficulty);
    expect(computeDifficulty(POW_CONFIG.busyThreshold)).toBe(POW_CONFIG.busyDifficulty);
    expect(computeDifficulty(POW_CONFIG.floodThreshold - 1)).toBe(POW_CONFIG.busyDifficulty);
    expect(computeDifficulty(POW_CONFIG.floodThreshold)).toBe(POW_CONFIG.maxDifficulty);
  });

  it('checks leading zero bits across byte boundaries and rejects out-of-range bit counts', () => {
    const digest = new Uint8Array([0x00, 0x0f, 0xff]);
    expect(hasLeadingZeroBits(digest, 0)).toBe(true);
    expect(hasLeadingZeroBits(digest, 8)).toBe(true);
    expect(hasLeadingZeroBits(digest, 12)).toBe(true);
    expect(hasLeadingZeroBits(digest, 13)).toBe(false);
    expect(hasLeadingZeroBits(digest, 16)).toBe(false);
    expect(hasLeadingZeroBits(new Uint8Array([0x00, 0x00, 0x00]), 24)).toBe(true);
    expect(hasLeadingZeroBits(digest, -1)).toBe(false);
    expect(hasLeadingZeroBits(digest, 25)).toBe(false);
    expect(hasLeadingZeroBits(digest, 1.5)).toBe(false);
  });

  it('solves and verifies challenges identically across sync solver and WebCrypto verifier', async () => {
    const solution = solvePow({ nonce: SAMPLE_NONCE, difficulty: 10 });
    expect(solution).not.toBeNull();
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: solution!.proof, difficulty: 10 })).toBe(
      true,
    );
    expect(
      await verifyPow({
        nonce: 'fedcba9876543210fedcba9876543210',
        proof: solution!.proof,
        difficulty: 10,
      }),
    ).toBe(false);
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: '', difficulty: 10 })).toBe(false);
  });

  it('rejects invalid difficulty, empty nonce, and malformed proofs during verification', async () => {
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: '0', difficulty: 0 })).toBe(false);
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: '0', difficulty: 33 })).toBe(false);
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: '0', difficulty: 10.5 })).toBe(false);
    expect(await verifyPow({ nonce: '', proof: '0', difficulty: 1 })).toBe(false);
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: 'bad:proof', difficulty: 1 })).toBe(false);
    expect(await verifyPow({ nonce: SAMPLE_NONCE, proof: 'a'.repeat(65), difficulty: 1 })).toBe(
      false,
    );
  });

  it('returns null when aborted, exhausted, or given invalid solver parameters', () => {
    expect(
      solvePow({
        nonce: SAMPLE_NONCE,
        difficulty: 20,
        shouldAbort: () => true,
      }),
    ).toBeNull();
    expect(solvePow({ nonce: SAMPLE_NONCE, difficulty: 10, maxAttempts: 1 })).toBeNull();
    expect(solvePow({ nonce: '', difficulty: 10 })).toBeNull();
    expect(solvePow({ nonce: SAMPLE_NONCE, difficulty: 0 })).toBeNull();
  });
});
