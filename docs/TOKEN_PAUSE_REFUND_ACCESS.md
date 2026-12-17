# Token Pause Behavior That Preserves Refund Access (#1645)

- **Repository**: `MDTechLabs/BridgeWise`
- **Workstream**: Escrow, token and accounting safety
- **Executable model**: [`src/escrow/token-pause/token-pause.service.ts`](../src/escrow/token-pause/token-pause.service.ts)
- **Executable evidence**: [`src/escrow/token-pause/token-pause.service.spec.ts`](../src/escrow/token-pause/token-pause.service.spec.ts)
- **Verification command**:
  `pnpm exec jest --runInBand --runTestsByPath src/escrow/token-pause/token-pause.service.spec.ts --moduleFileExtensions ts json js`

## 1. Objective

BridgeWise needs an emergency pause control for compromised, illiquid or
misbehaving bridgeable tokens without trapping user principal. Pausing a token
must stop new risk-taking operations while keeping refund and claim paths open.

## 2. Pause scopes

| Operation | Pausable | Rationale |
| --- | --- | --- |
| `deposit` | Yes | Stop accepting new user funds for a suspect asset. |
| `release` | Yes | Stop outbound settlement while a token is under investigation. |
| `mint` | Yes | Stop minting wrapped representation. |
| `burn` | Yes | Stop redemption/burn paths that are not refunds. |
| `refund` | **No** | Users must always be able to recover principal already held. |

Attempting to request a `refund` pause fails closed with `cannot-pause-refund`.
Global pauses (`token = "*"`) follow the same rule.

## 3. Authorization

- Only `admin` and `guardian` roles may pause or resume scopes.
- `operator` and `user` roles may read pause state but any mutation fails with
  `unauthorized`.
- Every pause and resume emits an audit event containing the actor, token,
  scopes, timestamp and optional reason. No secrets, keys or credentials are
  logged.

## 4. Accounting invariants

Pausing or resuming never mutates accounting state. The escrow ledger enforces:

- `held >= liabilities` at all times.
- `held == liabilities + fees` (before any burn; burns reduce both sides).
- `sum(principal[account]) == liabilities`.
- `messageId` is processed at most once, including refunds.
- Fee withdrawals are limited to collected fees and cannot touch liabilities.

## 5. Transition behavior

| Transition | Preconditions | Effect |
| --- | --- | --- |
| `deposit` | `deposit` not paused; positive amount; `protocolFee <= amount`; unseen message; wallet balance | `held += amount`; `liabilities += amount - protocolFee`; `fees += protocolFee` |
| `release` | `release` not paused; unseen message; `amount <= principal` | `held -= amount`; `liabilities -= amount`; user credited |
| `refund` | unseen message; `principal > 0`; **no pause check** | full principal returned; `held -= principal`; `liabilities -= principal` |
| `mint` | `mint` not paused; unseen message | `held += amount`; `liabilities += amount` |
| `burn` | `burn` not paused; unseen message; `amount <= principal` | `held -= amount`; `liabilities -= amount`; `burned += amount` |
| `withdrawFees` | `amount <= fees`; post-withdraw solvency | `held -= amount`; `fees -= amount` |

## 6. Operational procedure

1. Guardian pauses the narrowest scopes required (prefer `deposit` first, then
   `release`/`mint`/`burn`).
2. Users can continue to call `refund` for their full recorded principal.
3. Monitor `held` and `liabilities`; `withdrawFees` remains bounded to fees.
4. Resume scopes individually once the incident is resolved.
5. If a token is permanently compromised, keep risk scopes paused and leave
   refunds available until claims are fully settled.

## 7. Residual risks

- The model assumes the underlying token can still transfer on the refund path.
  If the token itself blocks transfers (blacklist/freeze/non-transferable), see
  the dedicated recovery procedures for those cases.
- Off-chain executors must call `isPaused(token, operation)` before submitting
  transactions; on-chain enforcement is required for trust-minimised safety.
