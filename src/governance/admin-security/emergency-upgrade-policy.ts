/**
 * File: src/governance/admin-security/emergency-upgrade-policy.ts
 *
 * Emergency upgrade policy with mandatory post-action review (#1703).
 *
 * Normal upgrades go through the timelock (`TimelockExecutionService`) and
 * the UPGRADER role. The emergency path exists only to stop an active
 * incident, and is constrained so it cannot be used as a shortcut:
 *
 * - Initiation and approval are GUARDIAN-only; execution needs approvals
 *   from `guardianQuorum` distinct guardians (initiator included).
 * - A request must reference an incident and give a reason, and expires
 *   after `requestTtlMs`.
 * - The upgrade must pass compatibility checks: audited code hash, new
 *   implementation differs from the current one, storage layout is
 *   append-only, and config keys the running system needs are retained.
 * - The emergency path may not change accounting: the protocol state
 *   before/after must satisfy the governance invariants and reserves,
 *   liabilities, refunds and the replay floor must be unchanged.
 * - A request executes at most once.
 * - Every executed emergency action opens a post-action review that an
 *   ADMIN who took no part in the action must close within
 *   `reviewWindowMs`, either ratifying it or flagging rollback. While a
 *   review is overdue, or `maxOpenReviews` are open, new emergency actions
 *   are refused.
 *
 * All transitions are written to the privileged action audit log.
 */

import { randomUUID } from 'crypto';
import { AdminRoleRegistry } from './admin-role-registry';
import {
  AdminSecurityDeps,
  AdminSecurityError,
  EmergencyUpgradeRequest,
  PostActionReview,
  ProtocolStateSnapshot,
  UpgradeDescriptor,
} from './admin-security.types';
import { normaliseAddress } from './canonical';
import { GovernancePayloadInvariantChecker } from './governance-payload-invariants';

export interface EmergencyUpgradePolicyConfig extends AdminSecurityDeps {
  roles: AdminRoleRegistry;
  invariants: GovernancePayloadInvariantChecker;
  /** Code hashes of audited builds that may be deployed. */
  approvedCodeHashes: string[];
  /** Distinct guardian approvals required, default 2. */
  guardianQuorum?: number;
  /** Request lifetime, default 6h. */
  requestTtlMs?: number;
  /** Time allowed to close the post-action review, default 72h. */
  reviewWindowMs?: number;
  /** Max open reviews before new emergency actions are blocked, default 1. */
  maxOpenReviews?: number;
}

export interface CompatibilityReport {
  ok: boolean;
  problems: string[];
}

/** Storage layout must be append-only: existing slots keep name, type and position. */
export function checkUpgradeCompatibility(
  upgrade: UpgradeDescriptor,
  approvedCodeHashes: Iterable<string>,
): CompatibilityReport {
  const problems: string[] = [];
  const approved = new Set([...approvedCodeHashes].map((h) => h.toLowerCase()));

  if (!upgrade?.contract) problems.push('contract is required');
  if (!upgrade?.newImplementation)
    problems.push('new implementation is required');
  if (
    upgrade?.newImplementation &&
    upgrade?.currentImplementation &&
    normaliseAddress(upgrade.newImplementation) ===
      normaliseAddress(upgrade.currentImplementation)
  ) {
    problems.push('new implementation equals current implementation');
  }
  if (!upgrade?.codeHash || !approved.has(upgrade.codeHash.toLowerCase())) {
    problems.push('code hash is not an approved (audited) build');
  }

  const before = upgrade?.storageLayoutBefore ?? [];
  const after = upgrade?.storageLayoutAfter ?? [];
  if (after.length < before.length) {
    problems.push(
      `storage layout removes slots (${before.length} -> ${after.length})`,
    );
  }
  before.forEach((slot, i) => {
    const next = after[i];
    if (!next) return;
    if (
      String(next.slot) !== String(slot.slot) ||
      next.name !== slot.name ||
      next.type !== slot.type
    ) {
      problems.push(
        `storage slot ${i} changed: ${slot.name}:${slot.type}@${slot.slot} -> ${next.name}:${next.type}@${next.slot}`,
      );
    }
  });

  const newKeys = new Set(
    upgrade?.newConfigKeys ?? upgrade?.requiredConfigKeys ?? [],
  );
  for (const k of upgrade?.requiredConfigKeys ?? []) {
    if (!newKeys.has(k))
      problems.push(
        `config key ${k} is no longer read by the new implementation`,
      );
  }

  return { ok: problems.length === 0, problems };
}

export class EmergencyUpgradePolicy {
  private readonly roles: AdminRoleRegistry;
  private readonly invariants: GovernancePayloadInvariantChecker;
  private readonly approvedCodeHashes: string[];
  private readonly quorum: number;
  private readonly requestTtlMs: number;
  private readonly reviewWindowMs: number;
  private readonly maxOpenReviews: number;
  private readonly now: () => number;
  private readonly deps: AdminSecurityDeps;

  private readonly requests = new Map<string, EmergencyUpgradeRequest>();
  private readonly reviews = new Map<string, PostActionReview>();

  constructor(config: EmergencyUpgradePolicyConfig) {
    this.roles = config.roles;
    this.invariants = config.invariants;
    this.approvedCodeHashes = [...(config.approvedCodeHashes ?? [])];
    this.quorum = config.guardianQuorum ?? 2;
    if (!Number.isInteger(this.quorum) || this.quorum < 1) {
      throw new AdminSecurityError(
        'INVALID_INPUT',
        'guardianQuorum must be >= 1',
      );
    }
    this.requestTtlMs = config.requestTtlMs ?? 6 * 60 * 60 * 1000;
    this.reviewWindowMs = config.reviewWindowMs ?? 72 * 60 * 60 * 1000;
    this.maxOpenReviews = config.maxOpenReviews ?? 1;
    this.now = config.now ?? (() => Date.now());
    this.deps = config;
  }

  // ── Request lifecycle ────────────────────────────────────────────────────

  createRequest(
    initiator: string,
    upgrade: UpgradeDescriptor,
    incident: { incidentId: string; reason: string },
  ): EmergencyUpgradeRequest {
    this.roles.require(initiator, 'GUARDIAN', 'emergency.upgrade.create');
    if (!incident?.incidentId?.trim() || !incident?.reason?.trim()) {
      throw new AdminSecurityError(
        'INVALID_INPUT',
        'incidentId and reason are required',
      );
    }
    this.assertNoReviewBacklog(initiator);

    const compat = checkUpgradeCompatibility(upgrade, this.approvedCodeHashes);
    if (!compat.ok) {
      this.audit(
        initiator,
        'emergency.upgrade.create',
        'denied',
        compat.problems.join('; '),
      );
      throw new AdminSecurityError(
        'INCOMPATIBLE_UPGRADE',
        compat.problems.join('; '),
      );
    }

    const now = this.now();
    const request: EmergencyUpgradeRequest = {
      id: `emu-${randomUUID()}`,
      upgrade: { ...upgrade },
      reason: incident.reason.trim(),
      incidentId: incident.incidentId.trim(),
      initiator: normaliseAddress(initiator),
      approvals: [normaliseAddress(initiator)],
      createdAt: now,
      expiresAt: now + this.requestTtlMs,
      status: 'PENDING',
    };
    this.requests.set(request.id, request);
    this.audit(
      initiator,
      'emergency.upgrade.create',
      'success',
      request.reason,
      {
        requestId: request.id,
        incidentId: request.incidentId,
        contract: upgrade.contract,
        newImplementation: upgrade.newImplementation,
        codeHash: upgrade.codeHash,
      },
    );
    return this.copy(request);
  }

  approve(guardian: string, requestId: string): EmergencyUpgradeRequest {
    this.roles.require(guardian, 'GUARDIAN', 'emergency.upgrade.approve');
    const req = this.pending(requestId);
    const g = normaliseAddress(guardian);
    if (req.approvals.includes(g)) {
      throw new AdminSecurityError(
        'INVALID_STATE',
        'guardian already approved this request',
      );
    }
    req.approvals.push(g);
    this.audit(guardian, 'emergency.upgrade.approve', 'success', undefined, {
      requestId,
    });
    return this.copy(req);
  }

  cancel(actor: string, requestId: string): void {
    if (!this.roles.has(actor, 'GUARDIAN') && !this.roles.has(actor, 'ADMIN')) {
      this.audit(
        actor,
        'emergency.upgrade.cancel',
        'denied',
        'requires GUARDIAN or ADMIN',
      );
      throw new AdminSecurityError(
        'UNAUTHORIZED',
        `${actor} cannot cancel emergency requests`,
      );
    }
    const req = this.pending(requestId);
    req.status = 'CANCELLED';
    this.audit(actor, 'emergency.upgrade.cancel', 'success', undefined, {
      requestId,
    });
  }

  /**
   * Execute an approved request. `stateBefore` / `stateAfter` are the
   * protocol accounting snapshots around the upgrade (from a dry run / fork
   * simulation); the emergency path may not change them.
   */
  execute(
    executor: string,
    requestId: string,
    stateBefore: ProtocolStateSnapshot,
    stateAfter: ProtocolStateSnapshot,
  ): PostActionReview {
    this.roles.require(executor, 'GUARDIAN', 'emergency.upgrade.execute');
    const req = this.pending(requestId);
    this.assertNoReviewBacklog(executor);

    if (req.approvals.length < this.quorum) {
      this.audit(
        executor,
        'emergency.upgrade.execute',
        'denied',
        'quorum not met',
        { requestId },
      );
      throw new AdminSecurityError(
        'QUORUM_NOT_MET',
        `${req.approvals.length}/${this.quorum} guardian approvals`,
      );
    }
    // Approvals must still be held by current guardians (rotation/revocation aware).
    const live = req.approvals.filter((a) => this.roles.has(a, 'GUARDIAN'));
    if (live.length < this.quorum) {
      this.audit(
        executor,
        'emergency.upgrade.execute',
        'denied',
        'approvals from revoked guardians',
        { requestId },
      );
      throw new AdminSecurityError(
        'QUORUM_NOT_MET',
        'approvals no longer meet quorum after role changes',
      );
    }

    const report = this.invariants.checkTransition(stateBefore, stateAfter);
    const accountingChanged =
      stateBefore.totalReserves !== stateAfter.totalReserves ||
      stateBefore.totalLiabilities !== stateAfter.totalLiabilities ||
      stateBefore.pendingRefunds !== stateAfter.pendingRefunds ||
      stateBefore.replayNonceFloor !== stateAfter.replayNonceFloor;
    if (!report.ok || accountingChanged) {
      const why = [
        ...report.violations.map((v) => `${v.invariant}: ${v.message}`),
        ...(accountingChanged
          ? [
              'emergency path may not change accounting, refunds or replay state',
            ]
          : []),
      ].join('; ');
      this.audit(executor, 'emergency.upgrade.execute', 'denied', why, {
        requestId,
      });
      throw new AdminSecurityError('INVARIANT_VIOLATION', why);
    }

    const now = this.now();
    req.status = 'EXECUTED';
    req.executedAt = now;
    req.executedBy = normaliseAddress(executor);

    const review: PostActionReview = {
      id: `par-${randomUUID()}`,
      requestId,
      openedAt: now,
      dueAt: now + this.reviewWindowMs,
      status: 'OPEN',
    };
    this.reviews.set(review.id, review);

    this.audit(executor, 'emergency.upgrade.execute', 'success', req.reason, {
      requestId,
      incidentId: req.incidentId,
      approvals: req.approvals,
      reviewId: review.id,
      reviewDueAt: review.dueAt,
    });
    return { ...review };
  }

  // ── Post-action review ───────────────────────────────────────────────────

  completeReview(
    reviewer: string,
    reviewId: string,
    outcome: { ratify: boolean; findings: string },
  ): PostActionReview {
    this.roles.require(reviewer, 'ADMIN', 'emergency.review.complete');
    const review = this.reviews.get(reviewId);
    if (!review)
      throw new AdminSecurityError('NOT_FOUND', `review ${reviewId} not found`);
    if (review.status !== 'OPEN') {
      throw new AdminSecurityError(
        'INVALID_STATE',
        `review ${reviewId} already closed`,
      );
    }
    if (!outcome?.findings?.trim()) {
      throw new AdminSecurityError(
        'INVALID_INPUT',
        'review findings are required',
      );
    }
    const req = this.requests.get(review.requestId)!;
    const r = normaliseAddress(reviewer);
    if (
      r === req.initiator ||
      req.approvals.includes(r) ||
      r === req.executedBy
    ) {
      this.audit(
        reviewer,
        'emergency.review.complete',
        'denied',
        'reviewer took part in the action',
        { reviewId },
      );
      throw new AdminSecurityError(
        'SEPARATION_OF_DUTIES',
        'the reviewer must not have initiated, approved or executed the action',
      );
    }

    review.status = outcome.ratify ? 'RATIFIED' : 'ROLLBACK_REQUIRED';
    review.reviewer = r;
    review.findings = outcome.findings.trim();
    review.closedAt = this.now();
    this.audit(
      reviewer,
      'emergency.review.complete',
      'success',
      review.findings,
      {
        reviewId,
        requestId: review.requestId,
        status: review.status,
      },
    );
    return { ...review };
  }

  getRequest(requestId: string): EmergencyUpgradeRequest | undefined {
    const r = this.requests.get(requestId);
    return r ? this.copy(r) : undefined;
  }

  getReview(reviewId: string): PostActionReview | undefined {
    const r = this.reviews.get(reviewId);
    return r ? { ...r } : undefined;
  }

  openReviews(): PostActionReview[] {
    return [...this.reviews.values()]
      .filter((r) => r.status === 'OPEN')
      .map((r) => ({ ...r }));
  }

  overdueReviews(): PostActionReview[] {
    const now = this.now();
    return this.openReviews().filter((r) => now > r.dueAt);
  }

  // ── internals ────────────────────────────────────────────────────────────

  private pending(requestId: string): EmergencyUpgradeRequest {
    const req = this.requests.get(requestId);
    if (!req)
      throw new AdminSecurityError(
        'NOT_FOUND',
        `request ${requestId} not found`,
      );
    if (req.status !== 'PENDING') {
      throw new AdminSecurityError(
        'INVALID_STATE',
        `request ${requestId} is ${req.status}`,
      );
    }
    if (this.now() > req.expiresAt) {
      throw new AdminSecurityError('EXPIRED', `request ${requestId} expired`);
    }
    return req;
  }

  private assertNoReviewBacklog(actor: string): void {
    if (this.overdueReviews().length > 0) {
      this.audit(
        actor,
        'emergency.upgrade',
        'denied',
        'post-action review overdue',
      );
      throw new AdminSecurityError(
        'REVIEW_OVERDUE',
        'a post-action review is overdue',
      );
    }
    if (this.openReviews().length >= this.maxOpenReviews) {
      this.audit(
        actor,
        'emergency.upgrade',
        'denied',
        'too many open post-action reviews',
      );
      throw new AdminSecurityError(
        'REVIEW_OVERDUE',
        'close the open post-action review before another emergency action',
      );
    }
  }

  private copy(r: EmergencyUpgradeRequest): EmergencyUpgradeRequest {
    return { ...r, approvals: [...r.approvals], upgrade: { ...r.upgrade } };
  }

  private audit(
    actor: string,
    action: string,
    outcome: 'success' | 'denied',
    reason?: string,
    params?: Record<string, unknown>,
  ): void {
    this.deps.audit?.record({
      actor: actor || 'unknown',
      action,
      category: 'emergency',
      outcome,
      reason,
      params,
    });
  }
}
