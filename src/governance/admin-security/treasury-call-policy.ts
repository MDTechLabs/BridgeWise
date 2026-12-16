/**
 * File: src/governance/admin-security/treasury-call-policy.ts
 *
 * Restricts which calls treasury administration may make (#1705).
 *
 * The treasury may only call explicitly allowlisted `(target, selector)`
 * pairs, each with a per-call native value cap. Everything else is denied:
 *
 * - targets / selectors that are not allowlisted (or not yet active);
 * - the treasury itself, its proxy admin and any configured protected
 *   contract (bridge vault, escrow...), so admin calls cannot reach
 *   accounting or upgrade paths indirectly;
 * - forbidden selectors, even if someone tries to allowlist them:
 *   upgrade / ownership / role / self-destruct / delegatecall and generic
 *   forwarding entry points (`execute`, `multicall`, ...) that would turn an
 *   allowlisted target into an arbitrary-call proxy;
 * - zero-address targets and native value above the entry's cap.
 *
 * Widening the allowlist is ADMIN-only and only takes effect after
 * `changeDelayMs`. Narrowing it (removal) is immediate and may be done by an
 * ADMIN or a GUARDIAN. All decisions are audited.
 */

import { AdminRoleRegistry } from './admin-role-registry';
import {
  AdminSecurityDeps,
  AdminSecurityError,
  TreasuryAllowlistEntry,
  TreasuryCall,
} from './admin-security.types';
import { isZeroAddress, normaliseAddress, toBigInt } from './canonical';

/** Selectors (names or 4-byte ids) the treasury can never call. */
export const FORBIDDEN_TREASURY_SELECTORS: readonly string[] = [
  // upgrades / proxy administration
  'upgradeto',
  'upgradetoandcall',
  'changeadmin',
  'setimplementation',
  'upgrade',
  '0x3659cfe6', // upgradeTo(address)
  '0x4f1ef286', // upgradeToAndCall(address,bytes)
  '0x8f283970', // changeAdmin(address)
  // ownership / roles
  'transferownership',
  'renounceownership',
  'grantrole',
  'revokerole',
  'renouncerole',
  'setadmin',
  '0xf2fde38b', // transferOwnership(address)
  '0x715018a6', // renounceOwnership()
  '0x2f2ff15d', // grantRole(bytes32,address)
  // destructive / arbitrary execution
  'selfdestruct',
  'delegatecall',
  'execute',
  'executebatch',
  'multicall',
  'aggregate',
  'forward',
  'call',
  '0xac9650d8', // multicall(bytes[])
  '0xb61d27f6', // execute(address,uint256,bytes)
];

export interface TreasuryCallPolicyConfig extends AdminSecurityDeps {
  roles: AdminRoleRegistry;
  /** The treasury contract itself. */
  treasuryAddress: string;
  /** Proxy admin of the treasury (if upgradeable). */
  proxyAdminAddress?: string;
  /** Other contracts the treasury must never call directly (vault, escrow, bridge...). */
  protectedTargets?: string[];
  /** Delay before a newly allowlisted entry becomes usable, default 48h. */
  changeDelayMs?: number;
}

function key(target: string, selector: string): string {
  return `${normaliseAddress(target)}#${normaliseSelector(selector)}`;
}

export function normaliseSelector(selector: string): string {
  return (selector ?? '').trim().toLowerCase();
}

export function isForbiddenSelector(selector: string): boolean {
  return FORBIDDEN_TREASURY_SELECTORS.includes(normaliseSelector(selector));
}

export class TreasuryCallPolicy {
  private readonly roles: AdminRoleRegistry;
  private readonly treasury: string;
  private readonly blockedTargets: Set<string>;
  private readonly changeDelayMs: number;
  private readonly now: () => number;
  private readonly deps: AdminSecurityDeps;
  private readonly entries = new Map<string, TreasuryAllowlistEntry>();

  constructor(config: TreasuryCallPolicyConfig) {
    if (!config?.treasuryAddress || isZeroAddress(config.treasuryAddress)) {
      throw new AdminSecurityError(
        'INVALID_INPUT',
        'treasuryAddress is required',
      );
    }
    this.roles = config.roles;
    this.treasury = normaliseAddress(config.treasuryAddress);
    this.blockedTargets = new Set(
      [
        config.treasuryAddress,
        config.proxyAdminAddress,
        ...(config.protectedTargets ?? []),
      ]
        .filter((a): a is string => !!a)
        .map(normaliseAddress),
    );
    this.changeDelayMs = config.changeDelayMs ?? 48 * 60 * 60 * 1000;
    this.now = config.now ?? (() => Date.now());
    this.deps = config;
  }

  /** ADMIN-only. Queues a new allowlist entry that activates after the change delay. */
  proposeEntry(
    actor: string,
    entry: { target: string; selector: string; maxValue?: bigint | number },
  ): TreasuryAllowlistEntry {
    this.roles.require(actor, 'ADMIN', 'treasury.allowlist.propose');
    this.assertCallShape(
      actor,
      entry.target,
      entry.selector,
      'treasury.allowlist.propose',
    );

    const stored: TreasuryAllowlistEntry = {
      target: normaliseAddress(entry.target),
      selector: normaliseSelector(entry.selector),
      maxValue: toBigInt(entry.maxValue, 0n),
      activeFrom: this.now() + this.changeDelayMs,
      proposedBy: normaliseAddress(actor),
    };
    if (stored.maxValue < 0n) {
      throw new AdminSecurityError('INVALID_INPUT', 'maxValue must be >= 0');
    }
    this.entries.set(key(entry.target, entry.selector), stored);
    this.audit(actor, 'treasury.allowlist.propose', 'success', undefined, {
      target: stored.target,
      selector: stored.selector,
      maxValue: stored.maxValue.toString(),
      activeFrom: stored.activeFrom,
    });
    return { ...stored };
  }

  /** ADMIN or GUARDIAN. Removing permissions is immediate. */
  removeEntry(actor: string, target: string, selector: string): void {
    if (!this.roles.has(actor, 'ADMIN') && !this.roles.has(actor, 'GUARDIAN')) {
      this.audit(
        actor,
        'treasury.allowlist.remove',
        'denied',
        'requires ADMIN or GUARDIAN',
      );
      throw new AdminSecurityError(
        'UNAUTHORIZED',
        `${actor} cannot change the treasury allowlist`,
      );
    }
    if (!this.entries.delete(key(target, selector))) {
      throw new AdminSecurityError('NOT_FOUND', 'allowlist entry not found');
    }
    this.audit(actor, 'treasury.allowlist.remove', 'success', undefined, {
      target,
      selector,
    });
  }

  getEntry(
    target: string,
    selector: string,
  ): TreasuryAllowlistEntry | undefined {
    const e = this.entries.get(key(target, selector));
    return e ? { ...e } : undefined;
  }

  /**
   * Authorise a treasury call. Throws {@link AdminSecurityError} when the call
   * is not permitted; returns the matching allowlist entry otherwise.
   */
  authorize(actor: string, call: TreasuryCall): TreasuryAllowlistEntry {
    this.roles.require(actor, 'TREASURER', 'treasury.call');
    this.assertCallShape(actor, call.target, call.selector, 'treasury.call');

    const entry = this.entries.get(key(call.target, call.selector));
    if (!entry) {
      const anyForTarget = [...this.entries.values()].some(
        (e) => e.target === normaliseAddress(call.target),
      );
      return this.deny(
        actor,
        anyForTarget ? 'SELECTOR_NOT_ALLOWED' : 'TARGET_NOT_ALLOWED',
        anyForTarget
          ? 'selector not allowlisted for target'
          : 'target not allowlisted',
        call,
      );
    }
    if (this.now() < entry.activeFrom) {
      return this.deny(
        actor,
        'TIMELOCK_NOT_ELAPSED',
        'allowlist entry not active yet',
        call,
      );
    }
    const value = toBigInt(call.value, 0n);
    if (value < 0n || value > entry.maxValue) {
      return this.deny(
        actor,
        'VALUE_LIMIT',
        `value ${value} exceeds cap ${entry.maxValue}`,
        call,
      );
    }

    this.audit(actor, 'treasury.call', 'success', undefined, {
      target: entry.target,
      selector: entry.selector,
      value: value.toString(),
    });
    return { ...entry };
  }

  /** Non-throwing variant of {@link authorize}. */
  check(
    actor: string,
    call: TreasuryCall,
  ): { allowed: boolean; code?: string; reason?: string } {
    try {
      this.authorize(actor, call);
      return { allowed: true };
    } catch (err) {
      if (err instanceof AdminSecurityError) {
        return { allowed: false, code: err.code, reason: err.message };
      }
      throw err;
    }
  }

  private assertCallShape(
    actor: string,
    target: string,
    selector: string,
    action: string,
  ): void {
    if (!target || isZeroAddress(target)) {
      this.deny(
        actor,
        'TARGET_NOT_ALLOWED',
        'zero or empty target',
        { target, selector },
        action,
      );
    }
    if (!selector?.trim()) {
      this.deny(
        actor,
        'INVALID_INPUT',
        'selector is required',
        { target, selector },
        action,
      );
    }
    if (this.blockedTargets.has(normaliseAddress(target))) {
      this.deny(
        actor,
        'TARGET_NOT_ALLOWED',
        'treasury, proxy admin and protected contracts cannot be called by treasury administration',
        { target, selector },
        action,
      );
    }
    if (isForbiddenSelector(selector)) {
      this.deny(
        actor,
        'FORBIDDEN_SELECTOR',
        `selector ${selector} is never allowed`,
        { target, selector },
        action,
      );
    }
  }

  private deny(
    actor: string,
    code: AdminSecurityError['code'],
    message: string,
    call: Partial<TreasuryCall>,
    action = 'treasury.call',
  ): never {
    this.audit(actor, action, 'denied', `${code}: ${message}`, {
      target: call.target,
      selector: call.selector,
    });
    throw new AdminSecurityError(code, message);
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
      category: 'treasury',
      target: this.treasury,
      outcome,
      reason,
      params,
    });
  }
}
