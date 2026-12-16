/**
 * File: src/governance/admin-security/admin-role-registry.ts
 *
 * Least-privilege role registry for administrative actors.
 *
 * - Only ADMIN members can grant, revoke or rotate roles.
 * - Rotation swaps a member atomically (no window with zero or two holders).
 * - The last ADMIN can never be revoked or rotated away to nobody, so the
 *   system always stays recoverable.
 * - Every change (and every denied attempt) is written to the audit log.
 */

import {
  ADMIN_ROLES,
  AdminRole,
  AdminSecurityDeps,
  AdminSecurityError,
} from './admin-security.types';
import { normaliseAddress } from './canonical';

export class AdminRoleRegistry {
  private readonly members = new Map<AdminRole, Set<string>>();
  private readonly deps: AdminSecurityDeps;

  constructor(initialAdmins: string[], deps: AdminSecurityDeps = {}) {
    if (!initialAdmins?.length) {
      throw new AdminSecurityError(
        'INVALID_INPUT',
        'at least one initial ADMIN is required',
      );
    }
    for (const role of ADMIN_ROLES) this.members.set(role, new Set());
    for (const a of initialAdmins)
      this.members.get('ADMIN')!.add(normaliseAddress(a));
    this.deps = deps;
  }

  has(member: string, role: AdminRole): boolean {
    return this.members.get(role)!.has(normaliseAddress(member));
  }

  /** Throws UNAUTHORIZED unless `member` holds `role`. */
  require(member: string, role: AdminRole, action = 'admin-action'): void {
    if (!member || !this.has(member, role)) {
      this.audit(member || 'unknown', action, 'denied', `missing role ${role}`);
      throw new AdminSecurityError(
        'UNAUTHORIZED',
        `${member} does not hold role ${role}`,
      );
    }
  }

  holders(role: AdminRole): string[] {
    return [...this.members.get(role)!];
  }

  grant(actor: string, role: AdminRole, member: string): void {
    this.require(actor, 'ADMIN', 'roles.grant');
    this.assertRole(role);
    this.members.get(role)!.add(normaliseAddress(member));
    this.audit(actor, 'roles.grant', 'success', undefined, { role, member });
  }

  revoke(actor: string, role: AdminRole, member: string): void {
    this.require(actor, 'ADMIN', 'roles.revoke');
    this.assertRole(role);
    const set = this.members.get(role)!;
    const m = normaliseAddress(member);
    if (!set.has(m)) {
      throw new AdminSecurityError(
        'NOT_FOUND',
        `${member} does not hold role ${role}`,
      );
    }
    if (role === 'ADMIN' && set.size === 1) {
      this.audit(
        actor,
        'roles.revoke',
        'denied',
        'cannot revoke the last ADMIN',
        { role, member },
      );
      throw new AdminSecurityError(
        'LAST_ADMIN',
        'cannot revoke the last ADMIN',
      );
    }
    set.delete(m);
    this.audit(actor, 'roles.revoke', 'success', undefined, { role, member });
  }

  /** Atomically replace `from` with `to` for `role`. */
  rotate(actor: string, role: AdminRole, from: string, to: string): void {
    this.require(actor, 'ADMIN', 'roles.rotate');
    this.assertRole(role);
    const set = this.members.get(role)!;
    const f = normaliseAddress(from);
    const t = normaliseAddress(to);
    if (!set.has(f)) {
      throw new AdminSecurityError(
        'NOT_FOUND',
        `${from} does not hold role ${role}`,
      );
    }
    if (!t || f === t) {
      throw new AdminSecurityError(
        'INVALID_INPUT',
        'rotation target must be a different member',
      );
    }
    set.delete(f);
    set.add(t);
    this.audit(actor, 'roles.rotate', 'success', undefined, { role, from, to });
  }

  private assertRole(role: AdminRole): void {
    if (!ADMIN_ROLES.includes(role)) {
      throw new AdminSecurityError('INVALID_INPUT', `unknown role ${role}`);
    }
  }

  private audit(
    actor: string,
    action: string,
    outcome: 'success' | 'denied',
    reason?: string,
    params?: Record<string, unknown>,
  ): void {
    this.deps.audit?.record({
      actor,
      action,
      category: 'access-control',
      outcome,
      reason,
      params,
    });
  }
}
