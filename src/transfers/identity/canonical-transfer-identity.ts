/**
 * Canonical transfer identity for BridgeWise (#1593).
 *
 * A cross-chain transfer can be observed at several places: the source chain
 * event, the relayer message, and the destination chain event. All of these
 * must resolve to the same canonical transfer id so that retries, duplicate
 * messages, and reorg recovery cannot create a second transfer.
 *
 * The identity is derived only from the source-chain origin:
 *
 *   canonicalTransferId = "<sourceChainId>:<sourceTxHash>:<sourceEventIndex>"
 *
 * Destination observations carry the same canonical id instead of minting a
 * new one. Source chain id and tx hash are normalized so case differences or
 * a leading `0x` cannot split one transfer into two identities.
 */

export type ChainId = string | number;

export interface SourceTransferReference {
  sourceChainId: ChainId;
  sourceTxHash: string;
  sourceEventIndex: number;
}

export interface CanonicalTransferIdentity {
  canonicalTransferId: string;
  sourceChainId: string;
  sourceTxHash: string;
  sourceEventIndex: number;
}

export interface DestinationTransferReference {
  destinationChainId: ChainId;
  destinationTxHash: string;
  destinationEventIndex: number;
  canonicalTransferId: string;
}

export class InvalidTransferIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidTransferIdentityError';
  }
}

export function normalizeChainId(chainId: ChainId): string {
  const normalized = String(chainId ?? '').trim().toLowerCase();
  if (!normalized) {
    throw new InvalidTransferIdentityError('sourceChainId is required');
  }
  return normalized;
}

export function normalizeTxHash(txHash: string): string {
  const normalized = String(txHash ?? '')
    .trim()
    .toLowerCase()
    .replace(/^0x/, '');
  if (!normalized || !/^[0-9a-f]+$/.test(normalized)) {
    throw new InvalidTransferIdentityError('txHash must be a non-empty hex string');
  }
  return normalized;
}

function validateEventIndex(eventIndex: number): number {
  if (!Number.isInteger(eventIndex) || eventIndex < 0) {
    throw new InvalidTransferIdentityError('eventIndex must be a non-negative integer');
  }
  return eventIndex;
}

/** Deterministic canonical transfer id for a source-chain origin. */
export function deriveCanonicalTransferId(reference: SourceTransferReference): string {
  const chainId = normalizeChainId(reference.sourceChainId);
  const txHash = normalizeTxHash(reference.sourceTxHash);
  const eventIndex = validateEventIndex(reference.sourceEventIndex);
  return `${chainId}:${txHash}:${eventIndex}`;
}

/** Build the canonical identity record persisted by the API and relayer. */
export function buildCanonicalTransferIdentity(
  reference: SourceTransferReference,
): CanonicalTransferIdentity {
  return {
    canonicalTransferId: deriveCanonicalTransferId(reference),
    sourceChainId: normalizeChainId(reference.sourceChainId),
    sourceTxHash: normalizeTxHash(reference.sourceTxHash),
    sourceEventIndex: validateEventIndex(reference.sourceEventIndex),
  };
}

/** Attach a destination-chain observation to the canonical transfer id. */
export function linkDestinationTransfer(
  canonicalTransferId: string,
  destination: Omit<DestinationTransferReference, 'canonicalTransferId'>,
): DestinationTransferReference {
  if (!canonicalTransferId) {
    throw new InvalidTransferIdentityError('canonicalTransferId is required');
  }
  return {
    canonicalTransferId,
    destinationChainId: normalizeChainId(destination.destinationChainId),
    destinationTxHash: normalizeTxHash(destination.destinationTxHash),
    destinationEventIndex: validateEventIndex(destination.destinationEventIndex),
  };
}

/** True when both references resolve to the same canonical transfer. */
export function isSameCanonicalTransfer(
  a: SourceTransferReference,
  b: SourceTransferReference,
): boolean {
  return deriveCanonicalTransferId(a) === deriveCanonicalTransferId(b);
}
