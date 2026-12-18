import { FinalityPolicy } from './finality-thresholds';

/** Where a pending transfer's destination transaction was last seen. */
export interface DestinationRef {
  chain: string;
  txHash: string;
  blockNumber: number;
  blockHash: string;
}

export interface PendingTransfer {
  id: string;
  destination: DestinationRef;
}

/** What the destination chain reports now. Comes from an RPC, so it is untrusted input. */
export interface ChainObservation {
  headBlock: number;
  /** Where the transaction is in the current canonical chain, or null if it is not there. */
  inclusion: { blockNumber: number; blockHash: string } | null;
}

export type ReconcileAction =
  /** Nothing to change yet. */
  | 'keep_waiting'
  /** The transaction is final: the transfer can be marked completed. */
  | 'mark_confirmed'
  /** The transaction is gone and the reorg window has passed: resubmit with the same transfer id. */
  | 'resubmit';

export interface ReconcileDecision {
  transferId: string;
  action: ReconcileAction;
  reason: string;
  /** Why the decision was taken, to be persisted with it. */
  evidence: {
    chain: string;
    txHash: string;
    recordedBlock: number;
    recordedBlockHash: string;
    headBlock: number | null;
    inclusion: ChainObservation['inclusion'];
    /** True when the transaction is in a different block than the one recorded. */
    moved: boolean;
  };
}

/**
 * Decides what to do with a pending transfer after the destination chain may have reorganised.
 * Pure and repeatable: the same inputs always give the same decision, so running it twice is safe.
 *
 * - Included in the canonical chain: confirmed once final, otherwise keep waiting. A reorg that moved
 *   it to another block only restarts the count from the new block.
 * - Not included: keep waiting until the recorded block is deep enough to be final. Before that the
 *   transaction can still reappear, and resubmitting could pay twice. After that it is gone.
 */
export function reconcileTransfer(
  transfer: PendingTransfer,
  observation: ChainObservation,
  policy: FinalityPolicy,
): ReconcileDecision {
  const d = transfer.destination;
  const { inclusion, headBlock } = observation;
  const moved = inclusion !== null && (inclusion.blockHash !== d.blockHash || inclusion.blockNumber !== d.blockNumber);
  const evidence = {
    chain: d.chain,
    txHash: d.txHash,
    recordedBlock: d.blockNumber,
    recordedBlockHash: d.blockHash,
    headBlock,
    inclusion,
    moved,
  };
  const decide = (action: ReconcileAction, reason: string): ReconcileDecision => ({
    transferId: transfer.id,
    action,
    reason,
    evidence,
  });

  if (inclusion) {
    return policy.isFinal(d.chain, inclusion.blockNumber, headBlock)
      ? decide('mark_confirmed', moved ? 'final after being re-included in another block' : 'final')
      : decide('keep_waiting', moved ? 'moved by a reorg; waiting for finality' : 'included; waiting for finality');
  }
  return policy.isFinal(d.chain, d.blockNumber, headBlock)
    ? decide('resubmit', 'not in the canonical chain after the finality window')
    : decide('keep_waiting', 'not in the canonical chain yet; still inside the reorg window');
}

/**
 * Reconciles every pending transfer. A failed observation never changes a transfer: a flaky or
 * lying RPC must not cause a resubmission.
 */
export async function reconcileAll(
  transfers: PendingTransfer[],
  observe: (destination: DestinationRef) => Promise<ChainObservation>,
  policy: FinalityPolicy,
): Promise<ReconcileDecision[]> {
  return Promise.all(
    transfers.map(async (transfer) => {
      try {
        return reconcileTransfer(transfer, await observe(transfer.destination), policy);
      } catch (error) {
        const d = transfer.destination;
        return {
          transferId: transfer.id,
          action: 'keep_waiting' as const,
          reason: `observation failed: ${error instanceof Error ? error.message : String(error)}`,
          evidence: {
            chain: d.chain,
            txHash: d.txHash,
            recordedBlock: d.blockNumber,
            recordedBlockHash: d.blockHash,
            headBlock: null,
            inclusion: null,
            moved: false,
          },
        };
      }
    }),
  );
}
