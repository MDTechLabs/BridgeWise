import { AdminSecurityError, GovernancePayload } from './admin-security.types';
import { GovernancePayloadInvariantChecker } from './governance-payload-invariants';
import { healthyState } from './test-fixtures';

const BRIDGE = '0xb41d6e0000000000000000000000000000000001';
const VAULT = '0xb41d6e0000000000000000000000000000000002';

function checker() {
  return new GovernancePayloadInvariantChecker({
    allowedOperations: {
      [BRIDGE]: ['setFee', 'setPaused', 'setReplayNonceFloor'],
      [VAULT]: [
        'withdrawReserves',
        'depositReserves',
        'writeOffLiability',
        'cancelRefunds',
      ],
    },
    paramBounds: {
      setFee: { feeBps: { min: 0, max: 500, required: true } },
      withdrawReserves: { amount: { min: 1, required: true } },
    },
    maxActions: 5,
    maxFeeBps: 500,
  });
}

function payload(actions: GovernancePayload['actions']): GovernancePayload {
  return { id: 'gov-1', actions };
}

const names = (r: { violations: { invariant: string }[] }) =>
  r.violations.map((v) => v.invariant);

describe('GovernancePayloadInvariantChecker', () => {
  it('accepts a valid payload', () => {
    const r = checker().check(
      payload([
        { target: BRIDGE, operation: 'setFee', params: { feeBps: 40 } },
        {
          target: VAULT,
          operation: 'withdrawReserves',
          params: { amount: 100_000n },
        },
      ]),
      healthyState(),
    );
    expect(r).toEqual({ ok: true, violations: [] });
  });

  it('rejects empty, oversized and duplicated payloads', () => {
    const c = checker();
    expect(names(c.check(payload([]), healthyState()))).toContain('non-empty');
    const many = Array.from({ length: 6 }, (_, i) => ({
      target: BRIDGE,
      operation: 'setFee',
      params: { feeBps: i },
    }));
    expect(names(c.check(payload(many), healthyState()))).toContain(
      'max-actions',
    );
    const dup = {
      target: BRIDGE,
      operation: 'setPaused',
      params: { paused: true },
    };
    expect(names(c.check(payload([dup, dup]), healthyState()))).toContain(
      'duplicate-action',
    );
  });

  it('rejects unknown targets, operations and zero addresses', () => {
    const c = checker();
    expect(
      names(
        c.check(
          payload([
            { target: '0x1234', operation: 'setFee', params: { feeBps: 1 } },
          ]),
          healthyState(),
        ),
      ),
    ).toContain('target-allowlist');
    expect(
      names(
        c.check(
          payload([{ target: BRIDGE, operation: 'upgradeTo', params: {} }]),
          healthyState(),
        ),
      ),
    ).toContain('operation-allowlist');
    expect(
      names(
        c.check(
          payload([
            {
              target: '0x0000000000000000000000000000000000000000',
              operation: 'setFee',
              params: {},
            },
          ]),
          healthyState(),
        ),
      ),
    ).toContain('target');
  });

  it('enforces parameter bounds', () => {
    const c = checker();
    expect(
      names(
        c.check(
          payload([
            { target: BRIDGE, operation: 'setFee', params: { feeBps: 900 } },
          ]),
          healthyState(),
        ),
      ),
    ).toContain('param-bounds');
    expect(
      names(
        c.check(
          payload([{ target: BRIDGE, operation: 'setFee', params: {} }]),
          healthyState(),
        ),
      ),
    ).toContain('param-required');
  });

  it('rejects payloads that break solvency', () => {
    const r = checker().check(
      payload([
        {
          target: VAULT,
          operation: 'withdrawReserves',
          params: { amount: 200_000n },
        },
      ]),
      healthyState(),
    );
    expect(names(r)).toContain('solvency');
  });

  it('rejects payloads that erase user liabilities or refunds', () => {
    const c = checker();
    expect(
      names(
        c.check(
          payload([
            {
              target: VAULT,
              operation: 'writeOffLiability',
              params: { amount: 1n },
            },
          ]),
          healthyState(),
        ),
      ),
    ).toContain('liabilities-not-reduced');
    expect(
      names(
        c.check(
          payload([
            {
              target: VAULT,
              operation: 'cancelRefunds',
              params: { amount: 1n },
            },
          ]),
          healthyState(),
        ),
      ),
    ).toContain('refunds-not-reduced');
  });

  it('rejects a replay nonce floor moving backwards', () => {
    const r = checker().check(
      payload([
        {
          target: BRIDGE,
          operation: 'setReplayNonceFloor',
          params: { floor: 1n },
        },
      ]),
      healthyState(),
    );
    expect(names(r)).toContain('replay-floor-monotonic');
  });

  it('a later action cannot mask an earlier breach', () => {
    const r = checker().check(
      payload([
        {
          target: VAULT,
          operation: 'withdrawReserves',
          params: { amount: 500_000n },
        },
        {
          target: VAULT,
          operation: 'depositReserves',
          params: { amount: 500_000n },
        },
      ]),
      healthyState(),
    );
    expect(r.ok).toBe(false);
    expect(r.violations[0]).toMatchObject({
      invariant: 'solvency',
      actionIndex: 0,
    });
  });

  it('supports deployment-specific invariants', () => {
    const c = new GovernancePayloadInvariantChecker({
      allowedOperations: { [BRIDGE]: ['setPaused'] },
      extraInvariants: [
        {
          name: 'no-unpause',
          check: (b, a) =>
            b.paused && !a.paused ? 'cannot unpause by payload' : null,
        },
      ],
    });
    const r = c.check(
      payload([
        { target: BRIDGE, operation: 'setPaused', params: { paused: false } },
      ]),
      healthyState({ paused: true }),
    );
    expect(names(r)).toContain('no-unpause');
  });

  it('assertValid throws INVARIANT_VIOLATION', () => {
    try {
      checker().assertValid(
        payload([
          { target: VAULT, operation: 'cancelRefunds', params: { amount: 5n } },
        ]),
        healthyState(),
      );
      throw new Error('expected throw');
    } catch (e) {
      expect((e as AdminSecurityError).code).toBe('INVARIANT_VIOLATION');
    }
  });

  // Property-style check: random fee/reserve payloads are accepted iff the
  // resulting state is solvent and the fee is within bounds.
  it('property: accepts exactly the solvent, in-bounds payloads', () => {
    let seed = 1234567;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const c = checker();
    const before = healthyState();
    for (let i = 0; i < 300; i++) {
      const fee = rand(700);
      const withdraw = BigInt(rand(300_000) + 1);
      const r = c.check(
        payload([
          { target: BRIDGE, operation: 'setFee', params: { feeBps: fee } },
          {
            target: VAULT,
            operation: 'withdrawReserves',
            params: { amount: withdraw },
          },
        ]),
        before,
      );
      const solvent =
        before.totalReserves - withdraw >=
        before.totalLiabilities + before.pendingRefunds;
      expect(r.ok).toBe(fee <= 500 && solvent);
    }
  });
});
