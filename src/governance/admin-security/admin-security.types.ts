/**
 * File: src/governance/admin-security/admin-security.types.ts
 *
 * Shared types for BridgeWise administrative security controls:
 * roles, admin action envelopes, treasury calls, governance payloads,
 * protocol state snapshots and emergency upgrade requests.
 *
 * See docs/ADMIN_SECURITY_GOVERNANCE.md for the operator procedure.
 */

import type { PrivilegedActionAuditLog } from '../../audit/privileged/privileged-action-audit-log';

/** Least-privilege administrative roles. A member may hold several roles. */
export type AdminRole =
  /** Manages roles and allowlists; cannot move funds or upgrade alone. */
  | 'ADMIN'
  /** Can pause, shrink allowlists and initiate/approve emergency actions. */
  | 'GUARDIAN'
  /** Can execute allowlisted treasury calls. */
  | 'TREASURER'
  /** Can execute timelocked (non-emergency) upgrades. */
  | 'UPGRADER'
  /** Can execute approved governance payloads. */
  | 'EXECUTOR';

export const ADMIN_ROLES: readonly AdminRole[] = [
  'ADMIN',
  'GUARDIAN',
  'TREASURER',
  'UPGRADER',
  'EXECUTOR',
];

/** Error codes raised by the admin security controls. */
export type AdminSecurityErrorCode =
  | 'UNAUTHORIZED'
  | 'INVALID_INPUT'
  | 'LAST_ADMIN'
  | 'DOMAIN_MISMATCH'
  | 'EXPIRED'
  | 'TTL_TOO_LONG'
  | 'NONCE_MISMATCH'
  | 'REPLAY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'IN_PROGRESS'
  | 'TARGET_NOT_ALLOWED'
  | 'SELECTOR_NOT_ALLOWED'
  | 'FORBIDDEN_SELECTOR'
  | 'VALUE_LIMIT'
  | 'NOT_FOUND'
  | 'TIMELOCK_NOT_ELAPSED'
  | 'INVARIANT_VIOLATION'
  | 'INCOMPATIBLE_UPGRADE'
  | 'QUORUM_NOT_MET'
  | 'REVIEW_OVERDUE'
  | 'INVALID_STATE'
  | 'SEPARATION_OF_DUTIES';

export class AdminSecurityError extends Error {
  constructor(
    public readonly code: AdminSecurityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AdminSecurityError';
  }
}

/** Common dependencies: an optional audit log and an injectable clock. */
export interface AdminSecurityDeps {
  audit?: PrivilegedActionAuditLog;
  now?: () => number;
}

// ── Admin action envelopes (#1704) ──────────────────────────────────────────

/**
 * A signed/authorised administrative action. The digest of the envelope
 * (see `AdminActionReplayGuard.digest`) is what is executed exactly once.
 */
export interface AdminActionEnvelope {
  /** Execution domain, e.g. `"<chainId>:<contract>"`. Binds the action to one deployment. */
  domain: string;
  actor: string;
  action: string;
  target: string;
  params: Record<string, unknown>;
  /** Per-actor sequential nonce, starting at 0. */
  nonce: number;
  /** Epoch ms after which the envelope can no longer be executed. */
  expiresAt: number;
  /** Optional client key: retries with the same key and payload return the first result. */
  idempotencyKey?: string;
}

export type AdminActionExecutionStatus = 'EXECUTED' | 'DUPLICATE';

export interface AdminActionExecution<T> {
  status: AdminActionExecutionStatus;
  digest: string;
  result: T;
}

// ── Treasury calls (#1705) ──────────────────────────────────────────────────

export interface TreasuryCall {
  /** Contract the treasury would call. */
  target: string;
  /** Function name or 4-byte selector, e.g. `"transfer"` or `"0xa9059cbb"`. */
  selector: string;
  /** Native value sent with the call (wei / stroops), default 0. */
  value?: bigint | number;
  args?: Record<string, unknown>;
}

export interface TreasuryAllowlistEntry {
  target: string;
  selector: string;
  /** Maximum native value per call. */
  maxValue: bigint;
  /** Epoch ms at which the entry becomes usable (after the change delay). */
  activeFrom: number;
  proposedBy: string;
}

// ── Governance payloads (#1706) ─────────────────────────────────────────────

export interface GovernanceAction {
  target: string;
  operation: string;
  params: Record<string, unknown>;
}

export interface GovernancePayload {
  id: string;
  actions: GovernanceAction[];
}

/**
 * Accounting view of the protocol used for invariant checks. Amounts are in
 * the smallest unit of the accounting asset.
 */
export interface ProtocolStateSnapshot {
  /** Assets held to back user obligations. */
  totalReserves: bigint;
  /** Amounts owed to users (escrowed transfers, credited balances). */
  totalLiabilities: bigint;
  /** Refunds owed to users for failed/timed-out transfers. */
  pendingRefunds: bigint;
  /** Lowest nonce that may still be accepted; must never go backwards. */
  replayNonceFloor: bigint;
  /** Protocol fee in basis points. */
  feeBps: number;
  paused: boolean;
}

export interface InvariantViolation {
  invariant: string;
  message: string;
  actionIndex?: number;
}

export interface InvariantReport {
  ok: boolean;
  violations: InvariantViolation[];
}

// ── Emergency upgrades (#1703) ──────────────────────────────────────────────

export interface StorageSlot {
  name: string;
  type: string;
  /** Slot index (EVM) or storage key (Soroban). */
  slot: string | number;
}

export interface UpgradeDescriptor {
  contract: string;
  currentImplementation: string;
  newImplementation: string;
  /** Hash of the audited build being deployed. */
  codeHash: string;
  storageLayoutBefore: StorageSlot[];
  storageLayoutAfter: StorageSlot[];
  /** Config keys the running deployment relies on. */
  requiredConfigKeys?: string[];
  /** Config keys the new implementation reads. */
  newConfigKeys?: string[];
}

export type EmergencyRequestStatus = 'PENDING' | 'EXECUTED' | 'CANCELLED';

export interface EmergencyUpgradeRequest {
  id: string;
  upgrade: UpgradeDescriptor;
  reason: string;
  incidentId: string;
  initiator: string;
  approvals: string[];
  createdAt: number;
  expiresAt: number;
  status: EmergencyRequestStatus;
  executedAt?: number;
  executedBy?: string;
}

export type PostActionReviewStatus = 'OPEN' | 'RATIFIED' | 'ROLLBACK_REQUIRED';

export interface PostActionReview {
  id: string;
  requestId: string;
  openedAt: number;
  dueAt: number;
  status: PostActionReviewStatus;
  reviewer?: string;
  findings?: string;
  closedAt?: number;
}
