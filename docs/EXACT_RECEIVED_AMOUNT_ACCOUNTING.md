# Exact Received-Amount Accounting Specification (#1631)

- **Repository**: `MDTechLabs/BridgeWise`
- **Workstream**: Escrow, token and accounting safety
- **Executable model**: [`src/accounting/exact-received-amount/exact-received-amount-ledger.ts`](../src/accounting/exact-received-amount/exact-received-amount-ledger.ts)
- **Executable evidence**: [`src/accounting/exact-received-amount/exact-received-amount-ledger.spec.ts`](../src/accounting/exact-received-amount/exact-received-amount-ledger.spec.ts)
- **Verification command**:
  `pnpm exec jest --runInBand --runTestsByPath src/accounting/exact-received-amount/exact-received-amount-ledger.spec.ts --moduleFileExtensions ts json js`

## 1. Objective

BridgeWise must never credit, release or refund a nominal transfer amount when
the token actually delivered a different quantity. Fee-on-transfer (FoT),
burn-on-transfer, 100% tax and other non-standard tokens must be accounted for
using the measured balance delta at the contract boundary.

The source of truth is the token's own balance:

```
received = balanceAfter - balanceBefore
```

A provider quote, relayer assertion or caller-supplied `amount` is untrusted
input and is never used as credited value.

## 2. Accounting equation

Per token, the ledger maintains four state buckets and a set of cumulative
totals. Let:

- `held` — tracked physical units held by the vault
- `liabilities` — net principal owed to users (sum of per-account principal)
- `fees` — collected protocol fees not yet withdrawn
- `surplus` — unencumbered dust/rounding (earmarked for nobody)
- `depositFeeLoss` — token fee burned on inbound transfers
- `payoutFeeLoss` — token fee burned on outbound releases/refunds

The invariants enforced after every committed transition are:

1. **Solvency**: `held >= liabilities`.
2. **Exact decomposition**: `held == liabilities + fees + surplus`.
3. **Principal conservation**: `sum(principal[account]) == liabilities`.
4. **Conservation**:
   `grossDeposits + surplusSwept == held + releasedNet + refundedNet + burned + feesWithdrawn + surplusRescued + depositFeeLoss + payoutFeeLoss`.

## 3. State transitions

| Transition | Preconditions | Effect |
| --- | --- | --- |
| `deposit` | token registered; message unseen; `0 < nominal <= max`; `nominal >= min`; measured delta > 0; runtime delta equals reported receive; `protocolFee <= received` | `held += received`; `liabilities += received - protocolFee`; `fees += protocolFee`; `depositFeeLoss += nominal - received` |
| `release` | message unseen; `0 < amount <= principal`; sufficient held; in `gross-up` mode payout fee must fit `fees + surplus` | `held -= grossPaid`; `liabilities -= amount`; `releasedNet += receivedByUser`; `payoutFeeLoss += grossPaid - receivedByUser` |
| `refund` | same as release, `amount == full principal` | same accounting as release, `refundedNet += receivedByUser` |
| `withdrawFees` | `amount <= fees`; post-withdraw solvency | `held -= amount`; `fees -= amount`; `feesWithdrawn += amount` |
| `burn` | `amount <= surplus` (unencumbered only) | `held -= amount`; `surplus -= amount`; `burned += amount` |
| `emergencyRescue` | `amount <= surplus` | `held -= amount`; `surplus -= amount`; `surplusRescued += amount` |
| `sweepSurplus` | corroborated positive physical drift | `held += drift`; `surplus += drift`; `surplusSwept += drift` |
| `reconcile` | read-only | compares `runtime.balanceOf(vault)` with `held` |

### Payout modes

- `pass-through` (default): the vault sends the claim amount gross and records
  the exact amount the recipient received. The token's outbound fee is borne by
  the recipient and disclosed via `receivedByUser`.
- `gross-up`: the vault computes the smallest gross amount that delivers the
  exact claim net of fee. The fee must be covered by `fees + surplus`; otherwise
  the payout fails closed (`insufficient-payout-buffer`) so the vault can never
  become insolvent or use another user's principal to subsidise a payout.

## 4. Supported token semantics

| Semantics | Behavior |
| --- | --- |
| `standard` | Expected delta equals requested amount. |
| `fee-on-transfer` | `transferFeeBps` in `[0, 10_000)`; delta is measured on every transfer. |
| `burn-on-transfer` | Same as FoT; zero delivery is rejected. |
| `rebasing` | Supported only through delta reconciliation and drift detection; rebase credits are never silently assigned to liabilities. |
| `non-standard` | Accepted only if delta measurement matches the runtime's actual balance change. |

Unsupported without an explicit adapter: `transferFeeBps >= 10_000` (100% tax),
tokens that report a balance delta different from the physical delta, tokens
with decimals outside `[0, 77]`, and tokens whose transfer returns a value that
disagrees with `balanceAfter - balanceBefore`.

## 5. Decimal conversion and rounding policy

- All amounts are integer smallest-unit `bigint` values; no floating point.
- Transfer fees round down (`fee = floor(amount * feeBps / 10_000)`), matching
  typical ERC-20/SEP-41 implementations.
- Gross-up selects the **smallest** gross `g` such that
  `g - floor(g * feeBps / 10_000) >= net`. With floor fee rounding this yields
  exactly `net`, never more.
- Dust deposits below `minDepositRaw` and amounts above `maxDepositRaw` are
  rejected before any transfer.

## 6. Authorization and rescue boundary

Only unencumbered `surplus` may be burned or rescued. The vault never lets an
administrative path withdraw assets backing `liabilities` or collected `fees`.
`withdrawFees` is limited to the collected fee bucket and checked against
remaining liabilities.

## 7. Duplicate execution and partial failure

- Every processed `messageId` is recorded in a `consumed` set. Duplicate
  deposits, releases and refunds are rejected without mutating state.
- All validation (`zero-received`, `duplicate-message`, `insufficient-*`, bounds,
  decimal mismatch) occurs before any ledger or runtime mutation, so a failed
  call leaves state byte-for-byte unchanged.

## 8. Reconciliation procedure

1. Pause new deposits and payouts for the affected token.
2. Call `reconcile(token)` to compare tracked `held` against a corroborated
   `balanceOf(vault)` observation.
3. `BALANCED` (`drift == 0`): no action.
4. `SURPLUS` (`drift > 0`): corroborate the observation, then call
   `sweepSurplus(token)` to move the drift into unencumbered `surplus`. Never
   increase liabilities from a surplus observation.
5. `SHORTFALL` (`drift < 0`): freeze the token and open an incident. Liabilities
   are never rewritten to hide a shortfall. Recovery requires governance review
   and a funded remediation plan.

## 9. Residual risks

- The model assumes the token's `balanceOf` is the final source of truth at the
  moment of measurement; reentrant tokens can manipulate intermediate balances
  and must be guarded by nonReentrant at the adapter boundary.
- Rebasing tokens whose positive rebase is not routed through `sweepSurplus`
  remain outside user liabilities by design and are frozen on negative drift.
- `pass-through` mode does not subsidise outbound FoT fees; integrators that
  require exact net payouts must run `gross-up` mode with a funded fee buffer.
