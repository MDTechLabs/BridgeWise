/**
 * File: src/governance/admin-security/test-fixtures.ts
 *
 * Shared fixtures for the admin security specs.
 */

import { PrivilegedActionAuditLog } from '../../audit/privileged/privileged-action-audit-log';
import { AdminRoleRegistry } from './admin-role-registry';
import { ProtocolStateSnapshot } from './admin-security.types';

export const ADMIN = '0xA11CE00000000000000000000000000000000001';
export const ADMIN2 = '0xA11CE00000000000000000000000000000000002';
export const GUARDIAN_1 = '0x6000000000000000000000000000000000000001';
export const GUARDIAN_2 = '0x6000000000000000000000000000000000000002';
export const GUARDIAN_3 = '0x6000000000000000000000000000000000000003';
export const TREASURER = '0x7000000000000000000000000000000000000001';
export const STRANGER = '0xBAD0000000000000000000000000000000000001';

export function clock(start = 1_700_000_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

export function setupRoles(now: () => number) {
  const audit = new PrivilegedActionAuditLog({ now });
  const roles = new AdminRoleRegistry([ADMIN], { audit, now });
  roles.grant(ADMIN, 'ADMIN', ADMIN2);
  roles.grant(ADMIN, 'GUARDIAN', GUARDIAN_1);
  roles.grant(ADMIN, 'GUARDIAN', GUARDIAN_2);
  roles.grant(ADMIN, 'GUARDIAN', GUARDIAN_3);
  roles.grant(ADMIN, 'TREASURER', TREASURER);
  return { audit, roles };
}

export function healthyState(
  overrides: Partial<ProtocolStateSnapshot> = {},
): ProtocolStateSnapshot {
  return {
    totalReserves: 1_000_000n,
    totalLiabilities: 800_000n,
    pendingRefunds: 50_000n,
    replayNonceFloor: 42n,
    feeBps: 30,
    paused: false,
    ...overrides,
  };
}
