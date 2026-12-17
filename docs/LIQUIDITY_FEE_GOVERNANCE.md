# Liquidity & Fee Governance Controls

Covers #1679, #1680, #1681, #1682.

## Fee reconciliation (#1679)
- Maintain per-transfer fee ledger: `transferId, asset, feeAmount, policyVersion, collectedAt`.
- `totalCollected` must equal sum(transfer fee records) minus authorized withdrawals/refunds.
- Reconciliation job/report flags drift; drift blocks treasury fee withdrawal.

## Treasury withdrawal safety (#1680)
- Treasury withdrawal computes `available = balance - pendingUserPrincipal - pendingRefunds - reservedFeesAdjustments`.
- Revert if amount > available.
- Pending user principal/refund liabilities are never withdrawable.

## LP exposure dashboard data model (#1681)
Expose metrics per pool/asset/chain:
- totalLiquidity, availableLiquidity, reservedPrincipal, pendingWithdrawals
- lpSharesSupply, lpExposureByProvider, utilizationBps, feeAccrued
- lastReconciledAt, solvencyStatus

## Emergency liquidity pause without blocking refunds (#1682)
- `liquidityEmergencyPause` blocks new deposits/routes/withdrawal execution as configured.
- MUST NOT block user refunds/claims for failed/expired transfers.
- Pause emits scope/reason/actor; unpause follows governance authorization.
