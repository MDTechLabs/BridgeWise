export interface AttestedSourceHeader {
  sourceChainId: bigint;
  blockNumber: number;
  blockHash: `0x${string}`;
  parentHash: `0x${string}`;
  transactionsRoot: `0x${string}`;
  receiptsRoot: `0x${string}`;
  timestamp: number;
}

export interface SourceTxInclusionInput {
  sourceChainId: bigint;
  targetChainId: bigint;
  sourceBlockNumber: number;
  txHash: `0x${string}`;
  txIndex: number;
  logIndex: number;
  sourceEmitter: string;
  txStatus: number;
  messageId: `0x${string}`;
  payloadHash: `0x${string}`;
  txMerkleProof: `0x${string}`[];
  receiptMerkleProof: `0x${string}`[];
}

export type InclusionRejectReason =
  | "OK"
  | "HEADER_NOT_FOUND"
  | "HEADER_NOT_FINALIZED"
  | "HEADER_STALE"
  | "UNAUTHORIZED_EMITTER"
  | "SOURCE_TX_REVERTED"
  | "INVALID_TX_PROOF"
  | "INVALID_RECEIPT_PROOF";

export interface SourceTxInclusionResult {
  included: boolean;
  reason: InclusionRejectReason;
  txLeaf?: `0x${string}`;
  receiptLeaf?: `0x${string}`;
  diagnostic: string;
}
