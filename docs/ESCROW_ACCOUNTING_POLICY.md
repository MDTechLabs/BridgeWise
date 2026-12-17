# Escrow accounting policy

Covers `contracts/execution/FallbackEscrow.sol` and `GasEscrow.sol`.

```sh
pnpm exec hardhat --config scripts/hardhat.escrow-conservation.config.ts test test/execution/Escrow*.test.ts
```

## Who can move funds

- A `FallbackEscrow` entry is paid only to its recipient.
- `emergencyWithdraw` takes at most the balance above user entitlements and
  reserved obligations.
- Only the `GasEscrow` operator (its deployer) can reserve a refund.

Residual risk: `GasEscrow.executeWithGasEscrow` still lets any caller direct an
external call from the contract. It holds native balance only, and the call
carries no value.

## Liabilities and liquidity

Per token, `liabilities = totalEntitlements + totalObligations`, and the
contract should always hold at least that much. `liquidityPosition(token)`
returns the balance, the liabilities, and either the available surplus or the
shortfall. Obligations can only be reserved from the available surplus.

Supported tokens deliver exactly the amount requested; fee-on-transfer tokens
are rejected at deposit. Amounts are the token's base units, with no decimal
conversion and so no rounding.

## Reconciliation

1. For each escrowed token, read `liquidityPosition(token)`.
2. Rebuild entitlements from `TokensEscrowed` minus `TokensClaimed`, and
   obligations from `ObligationsUpdated`. Both must match the contract.
3. A non-zero `shortfall` means the token changed the balance itself (rebase,
   seizure). `emergencyWithdraw` reverts in that state. Pause new deposits of
   that token and fund the shortfall before reopening.
4. A surplus is unencumbered and may be withdrawn after it has been explained.

Claims are paid first come, first served during a shortfall.

## Zero-value transfers

A zero amount writes no entry, adds nothing to the recipient's message list and
does not use up the message ID. It still emits `TokensEscrowed` with amount 0.

## Dust

The owner may set `minimumEscrowAmount` per token (default 0, no minimum).
Smaller deposits revert, so the funds stay with the sender. A raised minimum
does not affect entries already recorded.

When `MessageReceiverCore` owns the escrow, a failed message below the minimum
reverts as a whole, and the receiver has no function to change the minimum. Set
it before transferring ownership to the receiver.
