# Liquidity Accounting Invariants

Covers #1671, #1672, #1673, #1674.

## LP share accounting invariant (#1671)
- On deposit: `sharesMinted = deposit * totalShares / totalAssets` (with defined rounding).
- On withdrawal: `assetsOut = sharesBurned * totalAssets / totalShares`.
- Invariant: `sum(shares)` == `totalShares`; asset conservation holds across operations except explicit fees/loss events.

## Fair share pricing during simultaneous operations (#1672)
- Price shares using pre-operation pool state within atomic tx; serialize or use deterministic ordering.
- Same-block deposits/withdrawals receive fair price by formula; no ordering exploit.
- Emit snapshot: totalAssets, totalShares, shares/assets delta.

## First-depositor inflation attack prevention (#1673)
- Mitigations: virtual shares/assets offset or minimum initial deposit + dead shares.
- Reject dust deposit that would create disproportionate share ownership.
- Tests cover attacker front-run + victim deposit rounding loss.

## Liquidity utilization limits by chain and asset (#1674)
- Configure `maxUtilizationBps` per chain/asset.
- Block new commitments when utilization would exceed limit; allow repayments/refunds.
- Expose utilization in health/metrics and emit threshold events.
