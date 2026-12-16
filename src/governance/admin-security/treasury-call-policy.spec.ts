import { AdminSecurityError } from './admin-security.types';
import {
  TreasuryCallPolicy,
  FORBIDDEN_TREASURY_SELECTORS,
} from './treasury-call-policy';
import {
  ADMIN,
  GUARDIAN_1,
  STRANGER,
  TREASURER,
  clock,
  setupRoles,
} from './test-fixtures';

const TREASURY = '0x7EA5000000000000000000000000000000000001';
const PROXY_ADMIN = '0x7EA5000000000000000000000000000000000002';
const VAULT = '0x7EA5000000000000000000000000000000000003';
const USDC = '0x0000000000000000000000000000000000005dc0';
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const c = clock();
  const { roles, audit } = setupRoles(c.now);
  const policy = new TreasuryCallPolicy({
    roles,
    audit,
    now: c.now,
    treasuryAddress: TREASURY,
    proxyAdminAddress: PROXY_ADMIN,
    protectedTargets: [VAULT],
    changeDelayMs: 2 * DAY,
  });
  return { c, roles, audit, policy };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as AdminSecurityError).code;
  }
  return undefined;
}

function activeTransfer() {
  const s = setup();
  s.policy.proposeEntry(ADMIN, {
    target: USDC,
    selector: 'transfer',
    maxValue: 0,
  });
  s.c.advance(2 * DAY);
  return s;
}

describe('TreasuryCallPolicy', () => {
  it('allows an allowlisted call by a treasurer after the change delay', () => {
    const { policy } = activeTransfer();
    expect(
      policy.authorize(TREASURER, {
        target: USDC,
        selector: 'transfer',
        args: { to: '0x1', amount: 5 },
      }).selector,
    ).toBe('transfer');
  });

  it('new allowlist entries are timelocked', () => {
    const { policy } = setup();
    policy.proposeEntry(ADMIN, { target: USDC, selector: 'transfer' });
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, { target: USDC, selector: 'transfer' }),
      ),
    ).toBe('TIMELOCK_NOT_ELAPSED');
  });

  it('rejects unauthorized callers (direct and other privileged roles)', () => {
    const { policy } = activeTransfer();
    expect(
      codeOf(() =>
        policy.authorize(STRANGER, { target: USDC, selector: 'transfer' }),
      ),
    ).toBe('UNAUTHORIZED');
    expect(
      codeOf(() =>
        policy.authorize(GUARDIAN_1, { target: USDC, selector: 'transfer' }),
      ),
    ).toBe('UNAUTHORIZED');
    expect(
      codeOf(() =>
        policy.authorize(ADMIN, { target: USDC, selector: 'transfer' }),
      ),
    ).toBe('UNAUTHORIZED');
    expect(
      codeOf(() =>
        policy.proposeEntry(TREASURER, { target: USDC, selector: 'approve' }),
      ),
    ).toBe('UNAUTHORIZED');
  });

  it('rejects arbitrary targets and selectors', () => {
    const { policy } = activeTransfer();
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, {
          target: '0xdead00000000000000000000000000000000beef',
          selector: 'transfer',
        }),
      ),
    ).toBe('TARGET_NOT_ALLOWED');
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, { target: USDC, selector: 'approve' }),
      ),
    ).toBe('SELECTOR_NOT_ALLOWED');
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, {
          target: '0x0000000000000000000000000000000000000000',
          selector: 'transfer',
        }),
      ),
    ).toBe('TARGET_NOT_ALLOWED');
  });

  it('blocks proxy / self / protected-contract paths', () => {
    const { policy } = activeTransfer();
    for (const target of [TREASURY, PROXY_ADMIN, VAULT]) {
      expect(
        codeOf(() =>
          policy.authorize(TREASURER, { target, selector: 'transfer' }),
        ),
      ).toBe('TARGET_NOT_ALLOWED');
      expect(
        codeOf(() =>
          policy.proposeEntry(ADMIN, { target, selector: 'transfer' }),
        ),
      ).toBe('TARGET_NOT_ALLOWED');
    }
  });

  it('never allows upgrade, ownership, role or forwarding selectors, even via the allowlist', () => {
    const { policy } = setup();
    for (const selector of [
      'upgradeTo',
      'upgradeToAndCall',
      'transferOwnership',
      'grantRole',
      'multicall',
      'execute',
      'delegatecall',
      '0x3659cfe6',
    ]) {
      expect(
        codeOf(() => policy.proposeEntry(ADMIN, { target: USDC, selector })),
      ).toBe('FORBIDDEN_SELECTOR');
      expect(
        codeOf(() => policy.authorize(TREASURER, { target: USDC, selector })),
      ).toBe('FORBIDDEN_SELECTOR');
    }
    expect(FORBIDDEN_TREASURY_SELECTORS.length).toBeGreaterThan(10);
  });

  it('enforces the per-call native value cap', () => {
    const { policy, c } = setup();
    policy.proposeEntry(ADMIN, {
      target: USDC,
      selector: 'deposit',
      maxValue: 100n,
    });
    c.advance(2 * DAY);
    expect(
      policy.authorize(TREASURER, {
        target: USDC,
        selector: 'deposit',
        value: 100n,
      }),
    ).toBeDefined();
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, {
          target: USDC,
          selector: 'deposit',
          value: 101n,
        }),
      ),
    ).toBe('VALUE_LIMIT');
  });

  it('guardians can remove entries immediately; strangers cannot', () => {
    const { policy } = activeTransfer();
    expect(codeOf(() => policy.removeEntry(STRANGER, USDC, 'transfer'))).toBe(
      'UNAUTHORIZED',
    );
    policy.removeEntry(GUARDIAN_1, USDC, 'transfer');
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, { target: USDC, selector: 'transfer' }),
      ),
    ).toBe('TARGET_NOT_ALLOWED');
  });

  it('a rotated-out treasurer loses access immediately', () => {
    const { policy, roles } = activeTransfer();
    roles.rotate(ADMIN, 'TREASURER', TREASURER, STRANGER);
    expect(
      codeOf(() =>
        policy.authorize(TREASURER, { target: USDC, selector: 'transfer' }),
      ),
    ).toBe('UNAUTHORIZED');
    expect(
      policy.authorize(STRANGER, { target: USDC, selector: 'transfer' }),
    ).toBeDefined();
  });

  it('audits allowed and denied treasury calls', () => {
    const { policy, audit } = activeTransfer();
    policy.authorize(TREASURER, { target: USDC, selector: 'transfer' });
    policy.check(TREASURER, { target: USDC, selector: 'approve' });
    const entries = audit
      .exportEntries()
      .filter((e) => e.category === 'treasury');
    expect(entries.map((e) => `${e.action}:${e.outcome}`)).toEqual(
      expect.arrayContaining([
        'treasury.allowlist.propose:success',
        'treasury.call:success',
        'treasury.call:denied',
      ]),
    );
  });
});
