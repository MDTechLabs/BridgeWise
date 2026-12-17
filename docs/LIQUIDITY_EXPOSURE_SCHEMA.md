# Liquidity Exposure Schema (#1681)

```sql
-- logical model
LiquidityPoolSnapshot(
  chain_id, asset, block_time,
  total_liquidity, available_liquidity, reserved_principal,
  pending_withdrawals, utilization_bps, fee_accrued, solvency_status
)

LpPosition(
  provider, chain_id, asset, shares, principal_value, realized_fees
)
```

Invariants:
- available_liquidity + reserved_principal <= total_liquidity (+ tracked fees)
- sum(lp shares) == lpSharesSupply
- refunds payable unaffected by emergency pause state
