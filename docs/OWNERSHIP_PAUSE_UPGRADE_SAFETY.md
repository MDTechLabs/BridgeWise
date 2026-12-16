# Ownership, Pause and Upgrade Safety

Covers #1691, #1692, #1693, #1694.

## Two-step ownership transfer (#1691)
- Use `transferOwnership(pending)` + `acceptOwnership()` pattern.
- No single-step ownership overwrite; pending owner must accept.
- Emit `OwnershipTransferStarted/Accepted/Canceled`; cancel clears pending.

## Emergency pause scope (#1692)
- Pause scopes: `global`, `chain`, `asset`, `operation` (deposit/mint/release/withdraw).
- `pause(scope, key, reason)` requires PAUSER; emits scope+key+actor.
- Scoped pause blocks only affected operations; unrelated routes continue.
- Refund/claim paths remain available unless refund safety would be violated (explicit rule).

## Unpause authorization (#1693)
- `unpause` requires RECOVERY/ADMIN role distinct from PAUSER where configured.
- Actor who triggered pause cannot unpause unless explicitly authorized by policy.
- Unpause emits authorization evidence (role, approval id/timelock).

## Storage-layout compatibility gate (#1694)
- Upgrade pipeline runs storage-layout diff against previous release artifact.
- Fails on slot/ordering/type changes unless explicit migration manifest approves.
- CI/deploy blocks upgrade when gate fails; report attached to proposal (#1697).
