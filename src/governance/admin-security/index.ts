/**
 * File: src/governance/admin-security/index.ts
 *
 * Administrative security controls (#1703, #1704, #1705, #1706).
 */

export * from './admin-security.types';
export { AdminRoleRegistry } from './admin-role-registry';
export { AdminActionReplayGuard } from './admin-action-replay-guard';
export type { AdminActionReplayGuardConfig } from './admin-action-replay-guard';
export {
  FORBIDDEN_TREASURY_SELECTORS,
  TreasuryCallPolicy,
  isForbiddenSelector,
  normaliseSelector,
} from './treasury-call-policy';
export type { TreasuryCallPolicyConfig } from './treasury-call-policy';
export {
  DEFAULT_MAX_FEE_BPS,
  GovernancePayloadInvariantChecker,
  applyStandardOperation,
  defaultInvariants,
} from './governance-payload-invariants';
export type {
  GovernancePayloadInvariantConfig,
  ParamBound,
  PayloadSimulator,
  StateInvariant,
} from './governance-payload-invariants';
export {
  EmergencyUpgradePolicy,
  checkUpgradeCompatibility,
} from './emergency-upgrade-policy';
export type {
  CompatibilityReport,
  EmergencyUpgradePolicyConfig,
} from './emergency-upgrade-policy';
export { canonicalDigest, canonicalJson } from './canonical';
