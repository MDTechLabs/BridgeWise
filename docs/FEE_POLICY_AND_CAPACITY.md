# Fee Policy and Route Capacity Controls

Covers #1675, #1676, #1677, #1678.

## Dynamic route capacity (#1675)
- `capacity(asset, chain) = availableLiquidity - reservedPrincipal - minReserve - safetyBuffer`.
- Quotes/routes limited to capacity; re-evaluated at execution.
- Reject/queue when capacity insufficient; emit capacity snapshot.

## Fee policy versioning for in-flight transfers (#1676)
- Fee policy has immutable `version`, `effectiveAt`, params hash.
- Transfer stores `feePolicyVersion` at quote/lock time; settlement uses stored version.
- New policy applies only to new transfers; in-flight unaffected.

## Protocol fee collection/withdrawal authorization (#1677)
- Fees accrued per transfer into accounting ledger, not mixed with principal.
- Withdrawal requires TREASURER role + allowlisted recipient; emits amount/asset/actor/policy context.
- Block withdrawal when it violates solvency/liability checks.

## Fee recipient rotation with timelock (#1678)
- Recipient change is timelocked governance action: propose -> delay -> execute/cancel.
- Emit `FeeRecipientRotationProposed/Executed/Canceled`.
- Old recipient valid until execution; no instant silent replacement.
