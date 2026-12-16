# Admin Security: Emergency Upgrades, Replay Protection, Treasury Calls and Payload Invariants

Covers #1703, #1704, #1705 and #1706.
Code: `src/governance/admin-security/`

The aim is that admin power is **least-privilege, auditable and recoverable**, and that **no admin or emergency path can bypass accounting, replay or user-refund protections**.

---

## 1. Roles and permissions

| Role | Can | Cannot |
|---|---|---|
| `ADMIN` | Grant, revoke and rotate roles. Propose treasury allowlist entries (timelocked). Close post-action reviews. | Move treasury funds. Run or approve emergency upgrades. |
| `GUARDIAN` | Create, approve, execute and cancel emergency upgrade requests. Remove treasury allowlist entries (immediate). | Grant roles. Widen the treasury allowlist. Review its own emergency actions. |
| `TREASURER` | Execute allowlisted treasury calls within value caps. | Change the allowlist. Call non-allowlisted targets or selectors. |
| `UPGRADER` | Run timelocked (non-emergency) upgrades through `TimelockExecutionService`. | Use the emergency path. |
| `EXECUTOR` | Run governance payloads that pass the invariant checker. | Run payloads that fail the invariant checker. |

Holding one role never grants another, for example an `ADMIN` is not a `TREASURER` (`AdminRoleRegistry`).

**Rotation and revocation:**
- `rotate(actor, role, from, to)` swaps a member atomically, so there is never a moment with zero holders or two holders.
- `revoke` refuses to remove the last `ADMIN`, so the system always stays recoverable.
- Role changes apply immediately:
  - A rotated-out treasurer loses access at once.
  - Approvals from a revoked guardian stop counting toward emergency quorum.

## 2. Trust boundaries

- **Envelopes, payloads, calls and state snapshots are untrusted input.** They are validated before anything runs.
- **Admin envelopes are bound to one deployment** (`domain = "<chainId>:<contract>"`). They are rejected anywhere else.
- **Some targets can never be called by treasury administration:**
  - the treasury itself
  - its proxy admin
  - protected contracts (vault, escrow, bridge)

  This closes indirect paths into accounting and upgrades.
- **Generic forwarding entry points are forbidden** (`execute`, `multicall`, `delegatecall`, `call`, ...). They would turn an allowlisted target into an arbitrary-call proxy.

## 3. Delays

| Change | Default delay | Config |
|---|---|---|
| Normal upgrade or parameter change | 24h min / 7d max, 7d grace | `TimelockExecutionService` |
| New treasury allowlist entry | 48h | `TreasuryCallPolicy.changeDelayMs` |
| Treasury allowlist removal | immediate | n/a |
| Admin action envelope lifetime | at most 1h | `AdminActionReplayGuard.maxTtlMs` |
| Emergency request lifetime | 6h | `EmergencyUpgradePolicy.requestTtlMs` |
| Post-action review deadline | 72h | `EmergencyUpgradePolicy.reviewWindowMs` |

## 4. Emergency upgrade policy (#1703)

An emergency upgrade skips the timelock. It is allowed only under these conditions:

1. A `GUARDIAN` creates the request with an `incidentId` and a reason.
2. The upgrade passes `checkUpgradeCompatibility`:
   - the code hash is an approved (audited) build;
   - the implementation actually changes;
   - the storage layout is **append-only** (existing slots keep their name, type and position);
   - config keys the running system relies on are still read.
3. At least `guardianQuorum` (default 2) **distinct, currently active** guardians have approved.
4. The before/after protocol state passes the governance invariants, **and** the following are all unchanged:
   - reserves
   - liabilities
   - pending refunds
   - the replay nonce floor

   The emergency path can fix code, but it cannot move or erase money.
5. The request has not expired and has not already run (each request executes at most once).

Execution opens a **post-action review**:
- It must be closed within 72h by an `ADMIN` who did not initiate, approve or execute the action (separation of duties).
- The reviewer records findings and either **ratifies** the action or flags **ROLLBACK_REQUIRED**.
- While a review is open (default limit: 1) or overdue, new emergency requests are refused. This prevents a chain of unreviewed emergency actions.

### Operator procedure

1. **Open an incident** and record the `incidentId`.
2. **Build the fix from the audited pipeline** and add its code hash to `approvedCodeHashes`.
3. **Dry-run the upgrade on a fork** and capture the `stateBefore` and `stateAfter` snapshots:
   - `totalReserves`
   - `totalLiabilities`
   - `pendingRefunds`
   - `replayNonceFloor`
   - `feeBps`
   - `paused`
4. **Run the guardian steps:**
   - Guardian A: `createRequest`.
   - Guardian B: `approve`.
   - A guardian: `execute(stateBefore, stateAfter)`.
5. **Within 72h, an independent ADMIN runs `completeReview`**, with findings and either `ratify: true` or `ratify: false`.
6. **If `ROLLBACK_REQUIRED`:** follow `docs/UPGRADE_ROLLBACK_RUNBOOK.md` through the normal timelock.

**Pending transfers during an emergency:**
- Accounting and refund state cannot change on this path, so in-flight transfers keep their escrow and refund rights.
- Refunds for timed-out transfers stay claimable.
- Replay protection keeps its nonce floor, so already-processed messages cannot be replayed after the upgrade.

## 5. Admin action idempotency and replay protection (#1704)

`AdminActionReplayGuard.execute(envelope, handler)` runs each admin action at most once.

**What the digest covers.** A SHA-256 over canonical JSON of:
- `domain`
- `actor`
- `action`
- `target`
- `params`
- `nonce`
- `expiresAt`

Key order in the JSON does not affect the digest.

**What gets rejected:**

| Condition | Error |
|---|---|
| Wrong deployment | `DOMAIN_MISMATCH` |
| Expired envelope | `EXPIRED` |
| Envelope lifetime too long | `TTL_TOO_LONG` |
| Nonce is not the actor's next nonce (gap or reuse) | `NONCE_MISMATCH` |
| Envelope already executed | `REPLAY` |
| Same `idempotencyKey` used with a different payload | `IDEMPOTENCY_CONFLICT` |
| Re-entrant execution | `IN_PROGRESS` |

**Idempotent retries:** a retry with the same `idempotencyKey` and the same payload returns the first result (`DUPLICATE`) without running the action again.

**Failed handlers:** a failed handler consumes nothing, so the same envelope can be retried safely.

## 6. Treasury call restrictions (#1705)

`TreasuryCallPolicy.authorize(actor, call)` checks every treasury call. It requires:

- the `TREASURER` role;
- an active `(target, selector)` allowlist entry;
- native value at or below the entry's `maxValue`;
- a target that is not zero, not the treasury, not its proxy admin and not a protected contract;
- a selector that is not in `FORBIDDEN_TREASURY_SELECTORS`, which covers:
  - upgrades
  - ownership and role changes
  - self-destruct and delegatecall
  - generic forwarders such as `multicall` and `execute`

  Forbidden selectors cannot be allowlisted either.

**Allowlist changes:**
- Widening the allowlist is ADMIN-only and timelocked.
- Narrowing it is immediate (ADMIN or GUARDIAN).

## 7. Governance payload invariants (#1706)

`GovernancePayloadInvariantChecker.check(payload, stateBefore)` runs two gates.

**Gate 1: structure.**
- The payload must not be empty and must have at most `maxActions` actions.
- Every action must target an allowlisted, non-zero contract and use an operation allowed for that target.
- Parameters must be within their bounds, and required parameters must be present.
- No action may appear twice.

**Gate 2: state.** Each action is applied to the state snapshot. **After every step**, these invariants must hold:

| Invariant | Rule |
|---|---|
| `solvency` | reserves ≥ liabilities + pending refunds |
| `liabilities-not-reduced` | governance cannot write off user balances |
| `refunds-not-reduced` | governance cannot cancel refunds |
| `replay-floor-monotonic` | the replay nonce floor never goes backwards |
| `fee-bounds` | 0 ≤ fee ≤ `maxFeeBps` |

Because the invariants are checked after every step, a later action cannot hide an earlier breach (for example, withdraw then re-deposit).

**Extending and enforcing:**
- Deployments can add extra invariants (`extraInvariants`) and their own simulator.
- `assertValid` throws `INVARIANT_VIOLATION`.
- A payload that fails is rejected as a whole; none of its actions run.

## 8. Audit events

Every grant, revoke, rotation, allowlist change, treasury call, admin action, emergency step and review is written to `PrivilegedActionAuditLog` (`src/audit/privileged`). Denied attempts are recorded too. The log is hash-chained, and `verifyIntegrity()` detects tampering.

## 9. Tests

```bash
npx jest src/governance/admin-security
```

| Spec | Covers |
|---|---|
| `admin-role-registry.spec.ts` | Unauthorized and inherited-role callers, rotation, revocation, last-admin protection, audit |
| `admin-action-replay-guard.spec.ts` | Replay, idempotent retry, key conflict, cross-domain replay, nonce ordering, expiry, retry after failure, re-entrancy, audit correlation |
| `treasury-call-policy.spec.ts` | Allowlist timelock, unauthorized and other-role callers, arbitrary targets and selectors, proxy/self/protected targets, forbidden selectors, value caps, removal, treasurer rotation, audit |
| `governance-payload-invariants.spec.ts` | Structure, bounds, solvency, liabilities, refunds, replay floor, masking, custom invariants, and a property-based check over 300 random payloads |
| `emergency-upgrade-policy.spec.ts` | Compatibility checks, guardian-only access, quorum, revoked approvals, accounting immutability, single execution, expiry, review blocking, separation of duties, rollback flag, audit trail and integrity |

## 10. Residual risks

- **These are off-chain policy services.** On-chain contracts must enforce the same rules (role checks, selector allowlists, nonces) for full protection. Wire these services into the deployment tooling and relayers that build admin transactions.
- **State snapshots for emergency upgrades come from a fork dry-run.** A wrong snapshot weakens the accounting check. Capture the snapshots from an independent node.
- **Selector filtering uses names and known 4-byte IDs.** Contracts with unusual function names should add their selectors to the forbidden list.
- **State is kept in memory.** Production use needs durable storage for nonces, executed digests and reviews so that protections survive restarts.
