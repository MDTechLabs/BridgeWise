# Bridge Governance Role Matrix

Covers #1687, #1688, #1689, #1690.

## Role matrix (#1688)
| Role | Permissions | Not allowed |
|---|---|---|
| ADMIN/GOVERNOR | propose config, manage roles via timelock | bypass timelock, move funds |
| PAUSER | pause scoped/global operations | unpause (unless separately authorized), upgrade, withdraw |
| UPGRADER | execute approved upgrades | pause treasury, change fees without governance |
| TREASURER | withdraw protocol fees within policy | upgrade/pause/config changes |
| RECOVERY | unpause/cancel emergency per policy | withdraw/upgrade |

## Authority separation (#1689)
- Distinct keys/accounts for pauser, upgrader, treasury withdrawal.
- No shared EOA for privileged roles; multisig/timelock for admin/upgrader/treasury.
- Deployment checks fail when same address holds incompatible roles.

## Timelocked high-impact changes (#1690)
High-impact: upgrades, fee recipient/policy, limits, allowlist removals, role grants.
Flow: propose -> min delay -> execute; cancel by guardian/governance.
Emit proposal id, eta, calldata hash, actor.

## Stress tests for one-sided liquidity depletion (#1687)
Required scenarios:
- sustained one-way withdrawals drain one side to min reserve
- route disables at threshold; refunds remain available
- queue/partial fulfillment behavior under depletion
- accounting solvency invariant holds (no negative available liquidity)
