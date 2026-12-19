import { DEFAULT_FINALITY_RULES, FinalityPolicy, UnknownChainError } from './finality-thresholds';

describe('finality thresholds (#1610)', () => {
  const policy = new FinalityPolicy();

  it('counts the including block as the first confirmation', () => {
    expect(policy.confirmations(100, 100)).toBe(1);
    expect(policy.confirmations(100, 163)).toBe(64);
    expect(policy.confirmations(100, 99)).toBe(0);
  });

  it('is final at exactly the configured depth and not one block earlier', () => {
    expect(policy.isFinal('ethereum', 100, 162)).toBe(false);
    expect(policy.isFinal('ethereum', 100, 163)).toBe(true);
    expect(policy.isFinal('stellar', 100, 100)).toBe(true);
    expect(policy.isFinal('bsc', 100, 113)).toBe(false);
    expect(policy.isFinal('bsc', 100, 114)).toBe(true);
  });

  it('reports the blocks still to wait, never below zero', () => {
    expect(policy.remaining('ethereum', 100, 100)).toBe(63);
    expect(policy.remaining('ethereum', 100, 163)).toBe(0);
    expect(policy.remaining('ethereum', 100, 500)).toBe(0);
    expect(policy.remaining('ethereum', 100, 50)).toBe(64);
  });

  it('fails closed for a chain with no rule', () => {
    expect(() => policy.isFinal('solana', 1, 1_000_000)).toThrow(UnknownChainError);
    expect(() => policy.rule('solana')).toThrow('no finality rule configured for chain "solana"');
  });

  it('accepts operator overrides and rejects invalid ones', () => {
    const custom = new FinalityPolicy({ ethereum: { confirmations: 2 } });
    expect(custom.isFinal('ethereum', 10, 11)).toBe(true);
    expect(() => custom.rule('stellar')).toThrow(UnknownChainError);
    for (const confirmations of [0, -1, 1.5, Number.NaN]) {
      expect(() => new FinalityPolicy({ x: { confirmations } })).toThrow('integer confirmations >= 1');
    }
  });

  it('does not let callers change the shipped defaults through a policy', () => {
    const p = new FinalityPolicy();
    p.rule('ethereum').confirmations = 1;
    expect(DEFAULT_FINALITY_RULES.ethereum.confirmations).toBe(64);
  });
});
