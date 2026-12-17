# Liquidity Pool Safety Controls

Covers #1683, #1684, #1685, #1686.

## Withdrawal queue for illiquid pools (#1683)
- When available liquidity < requested withdrawal, enqueue remainder with FIFO position.
- Record `requestId, provider, asset, amount, requestedAt, status`.
- Process on liquidity inflow/repayment; emit `WithdrawalQueued/Fulfilled/Cancelled`.

## LP withdrawal slippage protection (#1684)
- Withdrawal requests accept `minAssetsOut` (or `maxSlippageBps`).
- Revert if computed assets/shares output below minimum at execution.
- Applies to immediate and queued fulfillment paths.

## Pool imbalance thresholds (#1685)
- Track utilization/imbalance per pool: `utilization = borrowed_or_reserved / total`.
- Thresholds: `warn`, `restrict`, `disable_new_routes`.
- On breach: disable affected routes/chain-asset pairs; keep withdrawals/refunds per policy; emit alert/event.

## Bootstrap and minimum viable reserve (#1686)
- New pool must meet `minReserve` and `minLpCount`/bootstrap config before enabling routes.
- Block route activation when reserve < minimum viable reserve.
- Health check exposes bootstrap status and reserve deficit.
