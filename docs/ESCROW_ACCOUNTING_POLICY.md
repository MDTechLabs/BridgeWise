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
