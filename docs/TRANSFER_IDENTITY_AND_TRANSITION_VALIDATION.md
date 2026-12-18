# Transfer Identity and State Transition Validation

This note documents the rules added for issues #1593 and #1594.

## Canonical transfer identity (#1593)

A transfer has one identity, derived only from its source-chain origin:

```
canonicalTransferId = "<sourceChainId>:<sourceTxHash>:<sourceEventIndex>"
```

- `sourceChainId` is trimmed and lowercased.
- `sourceTxHash` is trimmed, lowercased, and has any leading `0x` removed.
- `sourceEventIndex` must be a non-negative integer.
- Destination-chain observations carry the same `canonicalTransferId` through
  `linkDestinationTransfer`; they never create a new identity.
- Duplicate source events, retried RPC responses, and destination events all
  resolve to the same id, so retries cannot create a second transfer.

Code: `src/transfers/identity/canonical-transfer-identity.ts`.

## Explicit state transition validation (#1594)

The authoritative transition table lives in
`src/transfers/state-machine/stellar/transition-validator.ts` and is also used
by `TransferStateMachine.applyValidatedTransition`.

Each rule defines:

- `from` and `to` transfer states.
- Allowed `actors`: `user`, `relayer`, `operator`, `system`.
- `requiredEvidence` keys that must be present and `true` before the transition
  is accepted.

Key behavior:

- Invalid transitions fail with `INVALID_TRANSITION`.
- Transitions from `COMPLETED` or `REFUNDED` fail with `TERMINAL_STATE`.
- Disallowed actors fail with `UNAUTHORIZED_ACTOR`.
- Missing evidence fails with `MISSING_EVIDENCE`.
- Repeating the current state is accepted as an idempotent no-op, so duplicate
  delivery or retry does not add an event.

## Finality and reorg assumptions

- The source-chain origin is the only identity anchor. A source reorg that
  replaces the source tx hash produces a different canonical id and must be
  reconciled by the indexer before destination execution.
- Destination finality is evidence (`destinationFinalized`) for `EXECUTING ->
  COMPLETED`; it is not a new identity.
- Operator recovery is limited to transitions that allow `operator` in the
  transition table. Terminal states cannot be reopened.
