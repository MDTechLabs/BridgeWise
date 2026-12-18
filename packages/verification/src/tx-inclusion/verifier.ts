import { computeReceiptLogLeaf, computeTxLeaf, verifyIndexedMerkleProof } from "./merkle";
import { AttestedSourceHeader, SourceTxInclusionInput, SourceTxInclusionResult } from "./types";

export interface SourceTxInclusionPolicy {
  canonicalSourceBridge: string;
  latestAttestedBlock: number;
  requiredConfirmations: number;
  maxHeaderAgeSecs: number;
  currentTimestampSec: number;
}

/**
 * Verifies source transaction and receipt/log inclusion against an independently
 * attested finalized source block header before accepting a bridge message.
 */
export function verifySourceTxInclusion(
  input: SourceTxInclusionInput,
  header: AttestedSourceHeader | undefined,
  policy: SourceTxInclusionPolicy,
): SourceTxInclusionResult {
  if (!header) {
    return {
      included: false,
      reason: "HEADER_NOT_FOUND",
      diagnostic: "No attested source block header found for sourceBlockNumber",
    };
  }

  if (
    policy.latestAttestedBlock < input.sourceBlockNumber ||
    policy.latestAttestedBlock - input.sourceBlockNumber < policy.requiredConfirmations
  ) {
    return {
      included: false,
      reason: "HEADER_NOT_FINALIZED",
      diagnostic: "Source block header has not reached required confirmation depth",
    };
  }

  if (
    policy.currentTimestampSec > header.timestamp &&
    policy.currentTimestampSec - header.timestamp > policy.maxHeaderAgeSecs
  ) {
    return {
      included: false,
      reason: "HEADER_STALE",
      diagnostic: "Source block header exceeds maximum allowed age",
    };
  }

  if (input.sourceEmitter.toLowerCase() !== policy.canonicalSourceBridge.toLowerCase()) {
    return {
      included: false,
      reason: "UNAUTHORIZED_EMITTER",
      diagnostic: "Source log emitter does not match canonical source bridge",
    };
  }

  if (input.txStatus !== 1) {
    return {
      included: false,
      reason: "SOURCE_TX_REVERTED",
      diagnostic: "Source transaction did not succeed (txStatus != 1)",
    };
  }

  const txLeaf = computeTxLeaf(
    input.sourceChainId,
    input.sourceBlockNumber,
    input.txHash,
    input.txIndex,
  );
  if (!verifyIndexedMerkleProof(txLeaf, input.txIndex, input.txMerkleProof, header.transactionsRoot)) {
    return {
      included: false,
      reason: "INVALID_TX_PROOF",
      txLeaf,
      diagnostic: "Transaction Merkle proof does not verify against attested transactionsRoot",
    };
  }

  const receiptLeaf = computeReceiptLogLeaf({
    sourceChainId: input.sourceChainId,
    sourceBlockNumber: input.sourceBlockNumber,
    txHash: input.txHash,
    txIndex: input.txIndex,
    logIndex: input.logIndex,
    sourceEmitter: input.sourceEmitter,
    txStatus: input.txStatus,
    messageId: input.messageId,
    payloadHash: input.payloadHash,
  });
  if (
    !verifyIndexedMerkleProof(
      receiptLeaf,
      input.logIndex,
      input.receiptMerkleProof,
      header.receiptsRoot,
    )
  ) {
    return {
      included: false,
      reason: "INVALID_RECEIPT_PROOF",
      txLeaf,
      receiptLeaf,
      diagnostic: "Receipt/log Merkle proof does not verify against attested receiptsRoot",
    };
  }

  return {
    included: true,
    reason: "OK",
    txLeaf,
    receiptLeaf,
    diagnostic: "Source transaction and receipt log cryptographically verified",
  };
}
