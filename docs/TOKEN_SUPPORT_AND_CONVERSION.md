# Token support and decimal conversion

## Supported token behavior

`SupportedTokenVault` accepts a deposit only after the token has been reviewed and classified.

| Behavior | Deposits | Credited amount |
| --- | --- | --- |
| `Unsupported` (default) | rejected | none |
| `Standard` | accepted | must equal the requested amount |
| `FeeOnTransfer` | accepted | the amount that arrived |
| `Rebasing` | rejected | none |

Accounting equation, per token: `balanceOf(vault) >= liabilities`, where `liabilities` is the sum of all recorded deposits. The token's own balance is the source of truth for reserves, and `liabilities` for claims. The only admin transfer is `sweepSurplus`, which moves `balance - liabilities`.

### Reconciling a mismatch

1. Read `shortfall(token)`. Any value above zero means deposits, withdrawals and sweeps of that token already revert.
2. Set the token to `Unsupported` so it takes no new deposits once restored.
3. Find the cause from the token's transfer and rebase history.
4. Transfer the missing amount to the vault. Withdrawals reopen when `shortfall` reads zero.

### Residual risks

Classification is a manual review. A token misclassified as `Standard` can still pause, blacklist or lose balance later; the vault detects a lost balance but cannot recover it. Admin classification should sit behind a multisig.

```bash
pnpm exec hardhat --config scripts/hardhat.token-adapter.config.ts test test/tokens/SupportedTokenVault.test.ts
```

## Decimal registration

`TokenDecimalNormalizer.registerLocalToken` reads `decimals()` from the token and rejects a value that differs from the one supplied, or an address that cannot report it. Remote-chain pairs cannot be read on-chain, so `registerDecimalConfig` still takes the owner's value.

A registered pair's decimals can no longer be changed, because recorded amounts are denominated in them. Correcting a wrong registration means deploying a new normalizer.

```bash
pnpm exec hardhat --config scripts/hardhat.token-adapter.config.ts test test/tokens/TokenDecimalNormalizer.test.ts
```

## Overflow bounds

Every converted amount must fit in `uint128`. This applies to scale-up, scale-down and routes where both sides use the same decimals; anything larger reverts with `ScaleOverflow`. Decimals above 38 revert with `InvalidDecimals`.

## Rounding direction

| Conversion | Rounding | Used for |
| --- | --- | --- |
| `normalize` | none, reverts on residual | exact transfers |
| `normalizeForRoute` | none, reverts on residual | routed transfers |
| `normalizeDown` | down | amounts the bridge pays out or mints |
| `normalizeUp` | up | amounts a payer must lock or send |

Rounding always favours the bridge, so repeated conversions cannot create supply. This covers the decimal conversions in `TokenDecimalNormalizer`; oracle price scaling and fee maths are outside it.
