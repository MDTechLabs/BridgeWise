import { AdminSecurityError, UpgradeDescriptor } from './admin-security.types';
import {
  EmergencyUpgradePolicy,
  checkUpgradeCompatibility,
} from './emergency-upgrade-policy';
import { GovernancePayloadInvariantChecker } from './governance-payload-invariants';
import {
  ADMIN,
  ADMIN2,
  GUARDIAN_1,
  GUARDIAN_2,
  GUARDIAN_3,
  STRANGER,
  TREASURER,
  clock,
  healthyState,
  setupRoles,
} from './test-fixtures';

const HOUR = 60 * 60 * 1000;
const AUDITED_HASH = '0x' + 'ab'.repeat(32);

function upgrade(over: Partial<UpgradeDescriptor> = {}): UpgradeDescriptor {
  return {
    contract: '0xbridge',
    currentImplementation: '0ximpl-v1',
    newImplementation: '0ximpl-v1-hotfix',
    codeHash: AUDITED_HASH,
    storageLayoutBefore: [
      { name: 'owner', type: 'address', slot: 0 },
      { name: 'nonce', type: 'uint256', slot: 1 },
    ],
    storageLayoutAfter: [
      { name: 'owner', type: 'address', slot: 0 },
      { name: 'nonce', type: 'uint256', slot: 1 },
      { name: 'pausedRoutes', type: 'mapping', slot: 2 },
    ],
    requiredConfigKeys: ['feeCollector'],
    newConfigKeys: ['feeCollector', 'pausedRoutes'],
    ...over,
  };
}

function setup() {
  const c = clock();
  const { roles, audit } = setupRoles(c.now);
  const policy = new EmergencyUpgradePolicy({
    roles,
    audit,
    now: c.now,
    invariants: new GovernancePayloadInvariantChecker({
      allowedOperations: {},
    }),
    approvedCodeHashes: [AUDITED_HASH],
    guardianQuorum: 2,
    requestTtlMs: 6 * HOUR,
    reviewWindowMs: 72 * HOUR,
  });
  const incident = {
    incidentId: 'INC-42',
    reason: 'replay bug in message verifier',
  };
  return { c, roles, audit, policy, incident };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as AdminSecurityError).code;
  }
  return undefined;
}

function executed() {
  const s = setup();
  const req = s.policy.createRequest(GUARDIAN_1, upgrade(), s.incident);
  s.policy.approve(GUARDIAN_2, req.id);
  const review = s.policy.execute(
    GUARDIAN_1,
    req.id,
    healthyState(),
    healthyState(),
  );
  return { ...s, req, review };
}

describe('checkUpgradeCompatibility', () => {
  it('accepts an append-only layout with an audited hash', () => {
    expect(checkUpgradeCompatibility(upgrade(), [AUDITED_HASH])).toEqual({
      ok: true,
      problems: [],
    });
  });

  it('rejects unaudited builds, no-op upgrades, reordered/removed slots and dropped config', () => {
    const bad = checkUpgradeCompatibility(
      upgrade({
        codeHash: '0xdeadbeef',
        newImplementation: '0ximpl-v1',
        storageLayoutAfter: [{ name: 'nonce', type: 'uint256', slot: 0 }],
        newConfigKeys: [],
      }),
      [AUDITED_HASH],
    );
    expect(bad.ok).toBe(false);
    expect(bad.problems.join('\n')).toMatch(/approved/);
    expect(bad.problems.join('\n')).toMatch(/equals current/);
    expect(bad.problems.join('\n')).toMatch(/removes slots/);
    expect(bad.problems.join('\n')).toMatch(/slot 0 changed/);
    expect(bad.problems.join('\n')).toMatch(/feeCollector/);
  });
});

describe('EmergencyUpgradePolicy', () => {
  it('executes with guardian quorum and opens a post-action review', () => {
    const { review, policy, req } = executed();
    expect(review.status).toBe('OPEN');
    expect(policy.getRequest(req.id)!.status).toBe('EXECUTED');
    expect(policy.openReviews()).toHaveLength(1);
  });

  it('only guardians can create, approve or execute (direct and inherited roles)', () => {
    const { policy, incident } = setup();
    for (const who of [STRANGER, TREASURER, ADMIN]) {
      expect(codeOf(() => policy.createRequest(who, upgrade(), incident))).toBe(
        'UNAUTHORIZED',
      );
    }
    const req = policy.createRequest(GUARDIAN_1, upgrade(), incident);
    expect(codeOf(() => policy.approve(ADMIN, req.id))).toBe('UNAUTHORIZED');
    policy.approve(GUARDIAN_2, req.id);
    expect(
      codeOf(() =>
        policy.execute(STRANGER, req.id, healthyState(), healthyState()),
      ),
    ).toBe('UNAUTHORIZED');
  });

  it('requires an incident reference and reason', () => {
    const { policy } = setup();
    expect(
      codeOf(() =>
        policy.createRequest(GUARDIAN_1, upgrade(), {
          incidentId: '',
          reason: 'x',
        }),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('requires quorum from distinct guardians', () => {
    const { policy, incident } = setup();
    const req = policy.createRequest(GUARDIAN_1, upgrade(), incident);
    expect(codeOf(() => policy.approve(GUARDIAN_1, req.id))).toBe(
      'INVALID_STATE',
    );
    expect(
      codeOf(() =>
        policy.execute(GUARDIAN_1, req.id, healthyState(), healthyState()),
      ),
    ).toBe('QUORUM_NOT_MET');
  });

  it('approvals from revoked guardians no longer count', () => {
    const { policy, roles, incident } = setup();
    const req = policy.createRequest(GUARDIAN_1, upgrade(), incident);
    policy.approve(GUARDIAN_2, req.id);
    roles.revoke(ADMIN, 'GUARDIAN', GUARDIAN_2);
    expect(
      codeOf(() =>
        policy.execute(GUARDIAN_1, req.id, healthyState(), healthyState()),
      ),
    ).toBe('QUORUM_NOT_MET');
  });

  it('rejects incompatible upgrades before they can be approved', () => {
    const { policy, incident } = setup();
    expect(
      codeOf(() =>
        policy.createRequest(
          GUARDIAN_1,
          upgrade({ codeHash: '0x00' }),
          incident,
        ),
      ),
    ).toBe('INCOMPATIBLE_UPGRADE');
  });

  it('cannot change accounting, refunds or replay state', () => {
    const { policy, incident } = setup();
    for (const after of [
      healthyState({ totalReserves: 900_000n }),
      healthyState({ totalLiabilities: 700_000n }),
      healthyState({ pendingRefunds: 0n }),
      healthyState({ replayNonceFloor: 0n }),
    ]) {
      const req = policy.createRequest(GUARDIAN_1, upgrade(), incident);
      policy.approve(GUARDIAN_2, req.id);
      expect(
        codeOf(() => policy.execute(GUARDIAN_1, req.id, healthyState(), after)),
      ).toBe('INVARIANT_VIOLATION');
      policy.cancel(GUARDIAN_1, req.id);
    }
  });

  it('executes a request at most once', () => {
    const { policy, req } = executed();
    expect(
      codeOf(() =>
        policy.execute(GUARDIAN_1, req.id, healthyState(), healthyState()),
      ),
    ).toBe('INVALID_STATE');
  });

  it('expired requests cannot be executed', () => {
    const { policy, c, incident } = setup();
    const req = policy.createRequest(GUARDIAN_1, upgrade(), incident);
    policy.approve(GUARDIAN_2, req.id);
    c.advance(7 * HOUR);
    expect(
      codeOf(() =>
        policy.execute(GUARDIAN_1, req.id, healthyState(), healthyState()),
      ),
    ).toBe('EXPIRED');
  });

  it('blocks new emergency actions while a review is open or overdue', () => {
    const { policy, c, incident } = executed();
    expect(
      codeOf(() => policy.createRequest(GUARDIAN_3, upgrade(), incident)),
    ).toBe('REVIEW_OVERDUE');
    c.advance(73 * HOUR);
    expect(policy.overdueReviews()).toHaveLength(1);
    expect(
      codeOf(() => policy.createRequest(GUARDIAN_3, upgrade(), incident)),
    ).toBe('REVIEW_OVERDUE');
  });

  it('review must be closed by an independent admin', () => {
    const { policy, roles, review } = executed();
    expect(
      codeOf(() =>
        policy.completeReview(GUARDIAN_1, review.id, {
          ratify: true,
          findings: 'ok',
        }),
      ),
    ).toBe('UNAUTHORIZED');
    roles.grant(ADMIN, 'ADMIN', GUARDIAN_2);
    expect(
      codeOf(() =>
        policy.completeReview(GUARDIAN_2, review.id, {
          ratify: true,
          findings: 'ok',
        }),
      ),
    ).toBe('SEPARATION_OF_DUTIES');
    expect(
      codeOf(() =>
        policy.completeReview(ADMIN2, review.id, {
          ratify: true,
          findings: '',
        }),
      ),
    ).toBe('INVALID_INPUT');
    const closed = policy.completeReview(ADMIN2, review.id, {
      ratify: true,
      findings: 'hotfix verified on fork',
    });
    expect(closed.status).toBe('RATIFIED');
    expect(
      codeOf(() =>
        policy.completeReview(ADMIN, review.id, {
          ratify: false,
          findings: 'x',
        }),
      ),
    ).toBe('INVALID_STATE');
  });

  it('a rejected review flags rollback and unblocks the emergency path', () => {
    const { policy, review, incident } = executed();
    expect(
      policy.completeReview(ADMIN2, review.id, {
        ratify: false,
        findings: 'roll back to v1',
      }).status,
    ).toBe('ROLLBACK_REQUIRED');
    expect(policy.openReviews()).toHaveLength(0);
    expect(policy.createRequest(GUARDIAN_3, upgrade(), incident).status).toBe(
      'PENDING',
    );
  });

  it('writes the full lifecycle to the audit log', () => {
    const { policy, review, audit } = executed();
    policy.completeReview(ADMIN2, review.id, { ratify: true, findings: 'ok' });
    const trail = audit
      .exportEntries()
      .filter((e) => e.category === 'emergency')
      .map((e) => `${e.action}:${e.outcome}`);
    expect(trail).toEqual([
      'emergency.upgrade.create:success',
      'emergency.upgrade.approve:success',
      'emergency.upgrade.execute:success',
      'emergency.review.complete:success',
    ]);
    expect(audit.verifyIntegrity().valid).toBe(true);
  });
});
