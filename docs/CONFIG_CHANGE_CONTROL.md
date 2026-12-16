# Configuration Change Control

Covers #1699, #1700, #1701, #1702.

## Ownerless-role prevention (#1699)
- Critical roles (`ADMIN`, `PAUSER`, `UPGRADER`, `TREASURER`) MUST NOT be renounced if the action would leave zero holders.
- `renounceRole`/ownership transfer paths must revert when `roleHolderCount(role) == 1` for critical roles.
- Recovery path: rotate to a new holder, then revoke old holder.

## Complete config-change events (#1700)
Every asset/verifier config mutation emits:
- `actor`, `timestamp/block`, `chainId/contract`
- `field`, `oldValue`, `newValue`
- `changeId` (monotonic) and `reason`/proposal id

Required events: asset allowlist add/remove/update, verifier set/update/remove, limit/threshold changes.

## Configuration history endpoint (#1701)
Expose `GET /api/v1/config/history` (admin-authenticated) with filters:
`domain`, `field`, `actor`, `from`, `to`, `cursor`, `limit`.
Response rows include event metadata above; ordered by `(timestamp, changeId)` for stable pagination.

## Delayed allowlist removal (#1702)
Asset removals are two-step:
1. `scheduleAssetRemoval(asset, executesAt)` emits `AssetRemovalScheduled` (new deposits disabled immediately).
2. After delay and when pending transfers = 0, `executeAssetRemoval(asset)` emits `AssetRemovalExecuted`.

Guards:
- cancelable by authorized admin before execution.
- execution rechecks pending transfers/liabilities; reverts if non-zero.
- emergency removal requires explicit risk-ack flag and audit record; never bypasses user refund accounting.
