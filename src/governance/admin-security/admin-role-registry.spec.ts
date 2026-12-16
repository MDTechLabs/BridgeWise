import { AdminRoleRegistry } from './admin-role-registry';
import { AdminSecurityError } from './admin-security.types';
import {
  ADMIN,
  ADMIN2,
  GUARDIAN_1,
  STRANGER,
  TREASURER,
  clock,
  setupRoles,
} from './test-fixtures';

describe('AdminRoleRegistry', () => {
  it('requires at least one initial admin', () => {
    expect(() => new AdminRoleRegistry([])).toThrow(AdminSecurityError);
  });

  it('only ADMIN can grant roles (direct and inherited paths)', () => {
    const { roles } = setupRoles(clock().now);
    expect(() => roles.grant(STRANGER, 'TREASURER', STRANGER)).toThrow(
      /does not hold role ADMIN/,
    );
    // Holding another privileged role does not imply ADMIN.
    expect(() => roles.grant(GUARDIAN_1, 'ADMIN', GUARDIAN_1)).toThrow(
      /does not hold role ADMIN/,
    );
    expect(() => roles.grant(TREASURER, 'TREASURER', STRANGER)).toThrow(
      /does not hold role ADMIN/,
    );
    expect(roles.has(STRANGER, 'TREASURER')).toBe(false);
  });

  it('rotates a role atomically', () => {
    const { roles } = setupRoles(clock().now);
    roles.rotate(ADMIN, 'TREASURER', TREASURER, STRANGER);
    expect(roles.has(TREASURER, 'TREASURER')).toBe(false);
    expect(roles.has(STRANGER, 'TREASURER')).toBe(true);
    expect(roles.holders('TREASURER')).toHaveLength(1);
  });

  it('revokes roles but never the last admin', () => {
    const { roles } = setupRoles(clock().now);
    roles.revoke(ADMIN, 'ADMIN', ADMIN2);
    expect(roles.has(ADMIN2, 'ADMIN')).toBe(false);
    try {
      roles.revoke(ADMIN, 'ADMIN', ADMIN);
      throw new Error('expected LAST_ADMIN');
    } catch (e) {
      expect((e as AdminSecurityError).code).toBe('LAST_ADMIN');
    }
    expect(roles.has(ADMIN, 'ADMIN')).toBe(true);
  });

  it('a revoked admin loses its powers immediately', () => {
    const { roles } = setupRoles(clock().now);
    roles.revoke(ADMIN, 'ADMIN', ADMIN2);
    expect(() => roles.grant(ADMIN2, 'GUARDIAN', STRANGER)).toThrow(
      AdminSecurityError,
    );
  });

  it('audits grants, rotations and denied attempts', () => {
    const { roles, audit } = setupRoles(clock().now);
    roles.rotate(ADMIN, 'TREASURER', TREASURER, STRANGER);
    expect(() => roles.grant(STRANGER, 'ADMIN', STRANGER)).toThrow();
    const actions = audit
      .exportEntries()
      .map((e) => `${e.action}:${e.outcome}`);
    expect(actions).toContain('roles.grant:success');
    expect(actions).toContain('roles.rotate:success');
    expect(actions).toContain('roles.grant:denied');
  });
});
