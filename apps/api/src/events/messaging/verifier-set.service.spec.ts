import { VerifierSetError, VerifierSetRegistry } from './verifier-set.service';

const codeOf = (fn: () => void) => {
  try {
    fn();
  } catch (e) {
    return (e as VerifierSetError).code;
  }
  return undefined;
};

describe('VerifierSetRegistry', () => {
  const epoch1 = { epoch: 1, signers: ['a', 'b', 'c'], threshold: 2 };
  const epoch2 = { epoch: 2, signers: ['b', 'c', 'd'], threshold: 2 };
  let registry: VerifierSetRegistry;

  beforeEach(() => {
    registry = new VerifierSetRegistry(epoch1);
  });

  it('accepts a threshold of distinct members for the current epoch', () => {
    expect(codeOf(() => registry.assertSignatures(1, ['a', 'b']))).toBeUndefined();
  });

  it('rejects too few valid signers, outsiders and duplicates', () => {
    expect(codeOf(() => registry.assertSignatures(1, ['a']))).toBe('THRESHOLD_NOT_MET');
    expect(codeOf(() => registry.assertSignatures(1, ['a', 'x']))).toBe('THRESHOLD_NOT_MET');
    expect(codeOf(() => registry.assertSignatures(1, ['a', 'a']))).toBe('DUPLICATE_SIGNER');
  });

  it('rejects an epoch that has not started', () => {
    expect(codeOf(() => registry.assertSignatures(2, ['b', 'c']))).toBe('FUTURE_EPOCH');
  });

  it('keeps the old epoch valid only during the overlap', () => {
    registry.rotate(epoch2, 1000, 5000);
    expect(registry.currentEpoch).toBe(2);
    expect(codeOf(() => registry.assertSignatures(1, ['a', 'b'], 5999))).toBeUndefined();
    expect(codeOf(() => registry.assertSignatures(1, ['a', 'b'], 6000))).toBe('STALE_EPOCH');
    // a signer dropped by the rotation no longer counts toward the new epoch
    expect(codeOf(() => registry.assertSignatures(2, ['a', 'b'], 5500))).toBe('THRESHOLD_NOT_MET');
    expect(codeOf(() => registry.assertSignatures(2, ['b', 'd'], 5500))).toBeUndefined();
  });

  it('refuses skipped epochs, disjoint sets and malformed sets', () => {
    expect(codeOf(() => registry.rotate({ ...epoch2, epoch: 3 }, 0))).toBe('BAD_EPOCH');
    expect(codeOf(() => registry.rotate({ epoch: 2, signers: ['x', 'y'], threshold: 1 }, 0))).toBe('NO_OVERLAP');
    expect(codeOf(() => registry.rotate({ epoch: 2, signers: ['b', 'b'], threshold: 1 }, 0))).toBe('INVALID_SET');
    expect(registry.currentEpoch).toBe(1);
  });

  it('forgets epochs older than the previous one after a second rotation', () => {
    registry.rotate(epoch2, 10_000, 0);
    registry.rotate({ epoch: 3, signers: ['c', 'd', 'e'], threshold: 2 }, 10_000, 1);
    expect(codeOf(() => registry.assertSignatures(1, ['a', 'b'], 2))).toBe('STALE_EPOCH');
    expect(codeOf(() => registry.assertSignatures(2, ['c', 'd'], 2))).toBeUndefined();
  });
});
