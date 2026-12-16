# Liquidity Limits Config (#1674/#1673)

Example:
```yaml
liquidityLimits:
  - chain: ethereum
    asset: USDC
    minReserve: "1000000000"
    maxUtilizationBps: 8000
    minInitialDeposit: "1000000"
    virtualShares: "1000"
    virtualAssets: "1000"
```

Validation:
- maxUtilizationBps <= 10000
- minReserve/initial deposit non-negative integers (asset decimals)
- limits enforced before route enablement and before transfer commitment
