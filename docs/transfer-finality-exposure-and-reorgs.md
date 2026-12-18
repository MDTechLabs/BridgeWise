# Finality, exposure ceilings, liquidity reservations and reorg recovery

These rules live in `apps/api/src/treasury/` and are pure TypeScript with no I/O, so the API and the relayer can call
the same code and the same tests cover both.

| Module | Rule | Issue |
|--------|------|-------|
| `finality-thresholds.ts` | How many confirmations make a destination transaction final, per chain | #1610 |
| `exposure-ceilings.ts` | Ceilings on the value of open transfers per asset and per route | #1607 |
| `liquidity-gate.ts` | Reservations against a pool are admitted one at a time per pool | #1608 |
| `reorg-reconciler.ts` | What to do with a pending transfer after the destination chain reorganises | #1609 |

## Finality thresholds

The block that includes a transaction is confirmation 1. A transaction is final at `confirmations` blocks.
`DEFAULT_FINALITY_RULES` is a policy default, not a protocol guarantee; operators set the real values per
deployment:

| Chain | Default |
|-------|---------|
| ethereum | 64 |
| polygon | 128 |
| bsc | 15 |
| stellar | 1 (consensus finality) |

A chain with no rule is never final (`UnknownChainError`). Adding a chain means adding its rule first.

## Exposure ceilings

Open exposure is the sum of transfers that were accepted and not yet settled, refunded or failed.

- `perAsset[asset]` is required. It limits the asset across all routes. An asset without one is refused.
- `perRoute[routeAssetKey]` is optional and limits one asset on one route. It can only tighten the asset ceiling.
- `open(id, ...)` is idempotent per transfer id; reusing an id with other parameters throws.
- `close(id)` frees the exposure once. A closed id cannot be opened again.

Invariant: for every asset, open exposure never exceeds its ceiling.

## Liquidity reservations

`LiquidityReservations` is correct for callers that reserve synchronously. Real callers read the pool balance
first (an await) and then reserve, and two of them can interleave and spend the same liquidity. `LiquidityGate`
runs "read the balance, then reserve" as one step per pool, in arrival order. A failure does not block the
queue, and pools do not wait for each other. Reservation ids stay idempotent.

This protects one process. With several API or relayer processes the same check must also be enforced where
the funds are held (the contract or the database row lock); the gate does not replace that.

## Reorg recovery

`reconcileTransfer` compares what was recorded (block number and hash) with what the chain reports now:

| Observation | Decision |
|-------------|----------|
| In the canonical chain and final | `mark_confirmed` |
| In the canonical chain, not final yet (also after a reorg moved it) | `keep_waiting`; finality is counted from the block it is in now |
| Not in the canonical chain, recorded block not yet final | `keep_waiting`: it may be re-included, and resubmitting could pay twice |
| Not in the canonical chain, recorded block now past the finality depth | `resubmit` |

Each decision carries its evidence (recorded block and hash, head, current inclusion, whether it moved) to be
stored with the transfer. The functions are pure and repeatable, so running a reconcile twice is safe.

Assumptions and limits:

- RPC answers are untrusted. A failed observation, or a chain with no finality rule, always gives `keep_waiting`.
- `resubmit` must reuse the transfer id as the idempotency key, and the destination must reject a repeated message
  id. Without that, a transaction that was only delayed could be paid twice.
- A reorg deeper than the configured finality depth is outside what this can detect. An operator must handle it,
  starting from the stored evidence.
- Wiring these modules into the transfer state machine and the persistence layer is not part of this change.
