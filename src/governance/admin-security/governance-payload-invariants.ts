/**
 * File: src/governance/admin-security/governance-payload-invariants.ts
 *
 * Invariant checks for governance execution payloads (#1706).
 *
 * Before a governance payload is executed it goes through two gates:
 *
 * 1. Structural checks: non-empty, bounded size, every action targets an
 *    allowed (non-zero) contract with an operation permitted for that
 *    target, parameters within configured bounds, and no duplicated action.
 * 2. State invariants: the payload is applied to a snapshot of protocol
 *    state (via a pure simulator) and the before/after states must satisfy
 *    the protocol invariants:
 *      - reserves always cover liabilities + pending refunds (solvency);
 *      - governance can never reduce user liabilities or pending refunds;
 *      - the replay nonce floor never moves backwards;
 *      - the fee stays within [0, maxFeeBps].
 *
 * A payload that fails either gate is rejected as a whole; nothing in it
 * runs. Extra invariants can be supplied for deployment-specific rules.
 */

import {
  AdminSecurityError,
  GovernanceAction,
  GovernancePayload,
  InvariantReport,
  InvariantViolation,
  ProtocolStateSnapshot,
} from './admin-security.types';
import {
  canonicalJson,
  isZeroAddress,
  normaliseAddress,
  toBigInt,
} from './canonical';

export interface StateInvariant {
  name: string;
  /** Return a message when violated, or null when satisfied. */
  check(
    before: ProtocolStateSnapshot,
    after: ProtocolStateSnapshot,
  ): string | null;
}

export type PayloadSimulator = (
  state: ProtocolStateSnapshot,
  action: GovernanceAction,
) => ProtocolStateSnapshot;

export interface ParamBound {
  min?: bigint | number;
  max?: bigint | number;
  required?: boolean;
}

export interface GovernancePayloadInvariantConfig {
  /** target -> operations allowed on it. */
  allowedOperations: Record<string, string[]>;
  /** operation -> param name -> bounds. */
  paramBounds?: Record<string, Record<string, ParamBound>>;
  maxActions?: number;
  maxFeeBps?: number;
  /** Additional deployment-specific invariants. */
  extraInvariants?: StateInvariant[];
  /** How actions change state; defaults to {@link applyStandardOperation}. */
  simulator?: PayloadSimulator;
}

export const DEFAULT_MAX_FEE_BPS = 1_000; // 10%

/** Built-in protocol invariants. */
export function defaultInvariants(
  maxFeeBps = DEFAULT_MAX_FEE_BPS,
): StateInvariant[] {
  return [
    {
      name: 'solvency',
      check: (_b, a) =>
        a.totalReserves >= a.totalLiabilities + a.pendingRefunds
          ? null
          : `reserves ${a.totalReserves} < liabilities ${a.totalLiabilities} + refunds ${a.pendingRefunds}`,
    },
    {
      name: 'liabilities-not-reduced',
      check: (b, a) =>
        a.totalLiabilities >= b.totalLiabilities
          ? null
          : `governance cannot reduce user liabilities (${b.totalLiabilities} -> ${a.totalLiabilities})`,
    },
    {
      name: 'refunds-not-reduced',
      check: (b, a) =>
        a.pendingRefunds >= b.pendingRefunds
          ? null
          : `governance cannot reduce pending refunds (${b.pendingRefunds} -> ${a.pendingRefunds})`,
    },
    {
      name: 'replay-floor-monotonic',
      check: (b, a) =>
        a.replayNonceFloor >= b.replayNonceFloor
          ? null
          : `replay nonce floor moved backwards (${b.replayNonceFloor} -> ${a.replayNonceFloor})`,
    },
    {
      name: 'fee-bounds',
      check: (_b, a) =>
        Number.isInteger(a.feeBps) && a.feeBps >= 0 && a.feeBps <= maxFeeBps
          ? null
          : `fee ${a.feeBps} bps outside [0, ${maxFeeBps}]`,
    },
  ];
}

/**
 * Reference simulator for the standard governance operations. Unknown
 * operations leave the state unchanged (they are still subject to the
 * structural allowlist).
 */
export function applyStandardOperation(
  state: ProtocolStateSnapshot,
  action: GovernanceAction,
): ProtocolStateSnapshot {
  const next = { ...state };
  const p = action.params ?? {};
  switch (action.operation) {
    case 'setFee':
      next.feeBps = Number(p.feeBps);
      break;
    case 'setPaused':
      next.paused = Boolean(p.paused);
      break;
    case 'withdrawReserves':
      next.totalReserves = state.totalReserves - toBigInt(p.amount as bigint);
      break;
    case 'depositReserves':
      next.totalReserves = state.totalReserves + toBigInt(p.amount as bigint);
      break;
    case 'writeOffLiability':
      next.totalLiabilities =
        state.totalLiabilities - toBigInt(p.amount as bigint);
      break;
    case 'cancelRefunds':
      next.pendingRefunds = state.pendingRefunds - toBigInt(p.amount as bigint);
      break;
    case 'setReplayNonceFloor':
      next.replayNonceFloor = toBigInt(p.floor as bigint);
      break;
    default:
      break;
  }
  return next;
}

export class GovernancePayloadInvariantChecker {
  private readonly allowed: Map<string, Set<string>>;
  private readonly paramBounds: Record<string, Record<string, ParamBound>>;
  private readonly maxActions: number;
  private readonly invariants: StateInvariant[];
  private readonly simulator: PayloadSimulator;

  constructor(config: GovernancePayloadInvariantConfig) {
    this.allowed = new Map(
      Object.entries(config?.allowedOperations ?? {}).map(([t, ops]) => [
        normaliseAddress(t),
        new Set(ops),
      ]),
    );
    this.paramBounds = config.paramBounds ?? {};
    this.maxActions = config.maxActions ?? 20;
    this.invariants = [
      ...defaultInvariants(config.maxFeeBps ?? DEFAULT_MAX_FEE_BPS),
      ...(config.extraInvariants ?? []),
    ];
    this.simulator = config.simulator ?? applyStandardOperation;
  }

  /** Structural checks only. */
  validateStructure(payload: GovernancePayload): InvariantViolation[] {
    const v: InvariantViolation[] = [];
    if (!payload?.id)
      v.push({ invariant: 'payload-id', message: 'payload id is required' });
    const actions = payload?.actions;
    if (!Array.isArray(actions) || actions.length === 0) {
      v.push({ invariant: 'non-empty', message: 'payload has no actions' });
      return v;
    }
    if (actions.length > this.maxActions) {
      v.push({
        invariant: 'max-actions',
        message: `${actions.length} actions > max ${this.maxActions}`,
      });
    }

    const seen = new Set<string>();
    actions.forEach((action, i) => {
      if (!action?.target || isZeroAddress(action.target)) {
        v.push({
          invariant: 'target',
          message: 'zero or empty target',
          actionIndex: i,
        });
        return;
      }
      const ops = this.allowed.get(normaliseAddress(action.target));
      if (!ops) {
        v.push({
          invariant: 'target-allowlist',
          message: `target ${action.target} not allowed`,
          actionIndex: i,
        });
      } else if (!ops.has(action.operation)) {
        v.push({
          invariant: 'operation-allowlist',
          message: `operation ${action.operation} not allowed on ${action.target}`,
          actionIndex: i,
        });
      }

      const bounds = this.paramBounds[action.operation] ?? {};
      for (const [name, b] of Object.entries(bounds)) {
        const raw = action.params?.[name];
        if (raw === undefined || raw === null) {
          if (b.required) {
            v.push({
              invariant: 'param-required',
              message: `${action.operation}.${name} is required`,
              actionIndex: i,
            });
          }
          continue;
        }
        let n: bigint;
        try {
          n = toBigInt(raw as bigint);
        } catch {
          v.push({
            invariant: 'param-type',
            message: `${action.operation}.${name} must be an integer`,
            actionIndex: i,
          });
          continue;
        }
        if (b.min !== undefined && n < toBigInt(b.min)) {
          v.push({
            invariant: 'param-bounds',
            message: `${action.operation}.${name}=${n} < ${b.min}`,
            actionIndex: i,
          });
        }
        if (b.max !== undefined && n > toBigInt(b.max)) {
          v.push({
            invariant: 'param-bounds',
            message: `${action.operation}.${name}=${n} > ${b.max}`,
            actionIndex: i,
          });
        }
      }

      const fingerprint = canonicalJson({
        t: normaliseAddress(action.target),
        o: action.operation,
        p: action.params ?? {},
      });
      if (seen.has(fingerprint)) {
        v.push({
          invariant: 'duplicate-action',
          message: 'duplicated action in payload',
          actionIndex: i,
        });
      }
      seen.add(fingerprint);
    });
    return v;
  }

  /** Simulate the payload on `before` and evaluate every state invariant. */
  check(
    payload: GovernancePayload,
    before: ProtocolStateSnapshot,
  ): InvariantReport {
    const violations = this.validateStructure(payload);
    if (violations.length > 0) return { ok: false, violations };

    let state = { ...before };
    for (let i = 0; i < payload.actions.length; i++) {
      try {
        state = this.simulator(state, payload.actions[i]);
      } catch (err) {
        violations.push({
          invariant: 'simulation',
          message: `action failed to simulate: ${(err as Error)?.message}`,
          actionIndex: i,
        });
        return { ok: false, violations };
      }
      // Check after every step so a later action cannot mask an earlier breach.
      for (const inv of this.invariants) {
        const msg = inv.check(before, state);
        if (msg)
          violations.push({
            invariant: inv.name,
            message: msg,
            actionIndex: i,
          });
      }
      if (violations.length) break;
    }
    return { ok: violations.length === 0, violations };
  }

  /** Throws INVARIANT_VIOLATION when {@link check} fails. */
  assertValid(payload: GovernancePayload, before: ProtocolStateSnapshot): void {
    const report = this.check(payload, before);
    if (!report.ok) {
      throw new AdminSecurityError(
        'INVARIANT_VIOLATION',
        report.violations.map((x) => `${x.invariant}: ${x.message}`).join('; '),
      );
    }
  }

  /** Check that two snapshots satisfy the invariants (used for emergency actions). */
  checkTransition(
    before: ProtocolStateSnapshot,
    after: ProtocolStateSnapshot,
  ): InvariantReport {
    const violations: InvariantViolation[] = [];
    for (const inv of this.invariants) {
      const msg = inv.check(before, after);
      if (msg) violations.push({ invariant: inv.name, message: msg });
    }
    return { ok: violations.length === 0, violations };
  }
}
