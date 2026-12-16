# Upgrade & Admin Security Controls

Covers #1695, #1696, #1697, #1698.

## Implementation initialization lock (#1695)
- Implementation contracts MUST disable initializers in constructor (`_disableInitializers()`).
- Proxy deployment flow: deploy implementation -> assert not-initializable -> deploy proxy with init calldata -> verify initialized state.
- CI/deploy script fails if implementation can be initialized directly.

## Proxy admin separation (#1696)
- Proxy admin key/role is distinct from operational relayer/signer keys.
- Relayer keys: submit bridge operations only; no upgrade/admin selectors.
- Proxy admin: upgrade/ownership actions only; no relayer duties.
- Enforce via role matrix + deployment config checks; emit events on role assignment.

## Upgrade proposal evidence (#1697)
Every upgrade proposal must publish:
- target proxy, new implementation, calldata, value
- storage-layout compatibility report
- simulation/trace evidence (fork block, tests/commands, expected state diff)
- rollout/rollback plan

Store artifact hash in proposal record; reject execution if hash/evidence missing.

## Guardian rotation with delay/threshold (#1698)
- Guardian set managed by threshold policy (e.g., M-of-N).
- Rotation is two-step: `scheduleGuardianRotation(add/remove, eta)` -> `executeGuardianRotation` after delay.
- No rotation that drops guardians below threshold or to zero.
- Immediate emergency removal allowed only with higher quorum + audit event; replacement scheduled.
