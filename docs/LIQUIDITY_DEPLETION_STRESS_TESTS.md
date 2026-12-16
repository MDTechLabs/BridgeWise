# One-Sided Liquidity Depletion Stress Tests (#1687)

## Scenarios
1. **Drain to reserve floor**: repeated withdrawals on destination asset; assert route disabled at `minReserve`.
2. **Concurrent withdraw requests**: mixed sizes; assert FIFO queue / no over-disbursement.
3. **Depletion + refund**: failed transfers refunded while pool depleted; refund path not blocked.
4. **Rebalance recovery**: inflows restore capacity; routes re-enabled only after health checks.

## Evidence
- Test command/output attached in PR.
- Metrics: availableLiquidity, reservedPrincipal, utilizationBps, queueDepth.
- Pass criteria: no insolvency, no principal withdrawal by treasury, deterministic state.
