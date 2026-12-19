import { deriveCanonicalMessageId, hashCanonicalPayload } from "../../message-hashing/hasher";
import { buildIndexedMerkleTree, computeReceiptLogLeaf, computeTxLeaf } from "../merkle";
import { verifySourceTxInclusion } from "../verifier";
import { AttestedSourceHeader, SourceTxInclusionInput } from "../types";

describe("Source transaction & receipt inclusion verifier (TypeScript)", () => {
  const SOURCE_BRIDGE = "0x5555555555555555555555555555555555555555";
  const SENDER = "0x1111111111111111111111111111111111111111";

  function buildBlockFixture() {
    const sourceChainId = 1n;
    const targetChainId = 31337n;
    const sourceBlockNumber = 500;
    const payloadHash = hashCanonicalPayload("0xabcdef01");
    const messageId = deriveCanonicalMessageId(sourceChainId, targetChainId, SENDER, 0n);

    const txHashes: `0x${string}`[] = [
      ("0x" + "11".repeat(32)) as `0x${string}`,
      ("0x" + "22".repeat(32)) as `0x${string}`,
      ("0x" + "33".repeat(32)) as `0x${string}`,
    ];
    const txLeaves = txHashes.map((h, i) => computeTxLeaf(sourceChainId, sourceBlockNumber, h, i));
    const txTree = buildIndexedMerkleTree(txLeaves);

    const targetTxIndex = 1;
    const targetLogIndex = 2;
    const receiptLeaves: `0x${string}`[] = [
      computeReceiptLogLeaf({
        sourceChainId,
        sourceBlockNumber,
        txHash: txHashes[0],
        txIndex: 0,
        logIndex: 0,
        sourceEmitter: SOURCE_BRIDGE,
        txStatus: 1,
        messageId: ("0x" + "aa".repeat(32)) as `0x${string}`,
        payloadHash,
      }),
      computeReceiptLogLeaf({
        sourceChainId,
        sourceBlockNumber,
        txHash: txHashes[0],
        txIndex: 0,
        logIndex: 1,
        sourceEmitter: SOURCE_BRIDGE,
        txStatus: 1,
        messageId: ("0x" + "bb".repeat(32)) as `0x${string}`,
        payloadHash,
      }),
      computeReceiptLogLeaf({
        sourceChainId,
        sourceBlockNumber,
        txHash: txHashes[targetTxIndex],
        txIndex: targetTxIndex,
        logIndex: targetLogIndex,
        sourceEmitter: SOURCE_BRIDGE,
        txStatus: 1,
        messageId,
        payloadHash,
      }),
    ];
    const receiptTree = buildIndexedMerkleTree(receiptLeaves);

    const header: AttestedSourceHeader = {
      sourceChainId,
      blockNumber: sourceBlockNumber,
      blockHash: ("0x" + "99".repeat(32)) as `0x${string}`,
      parentHash: ("0x" + "88".repeat(32)) as `0x${string}`,
      transactionsRoot: txTree.root,
      receiptsRoot: receiptTree.root,
      timestamp: 1_800_000_000,
    };

    const input: SourceTxInclusionInput = {
      sourceChainId,
      targetChainId,
      sourceBlockNumber,
      txHash: txHashes[targetTxIndex],
      txIndex: targetTxIndex,
      logIndex: targetLogIndex,
      sourceEmitter: SOURCE_BRIDGE,
      txStatus: 1,
      messageId,
      payloadHash,
      txMerkleProof: txTree.getProof(targetTxIndex),
      receiptMerkleProof: receiptTree.getProof(targetLogIndex),
    };

    const policy = {
      canonicalSourceBridge: SOURCE_BRIDGE,
      latestAttestedBlock: 520,
      requiredConfirmations: 12,
      maxHeaderAgeSecs: 86_400,
      currentTimestampSec: 1_800_001_000,
    };

    return { header, input, policy };
  }

  it("accepts a validly included transaction and receipt log", () => {
    const { header, input, policy } = buildBlockFixture();
    const res = verifySourceTxInclusion(input, header, policy);
    expect(res.included).toBe(true);
    expect(res.reason).toBe("OK");
  });

  it("rejects unattested header, unfinalized block, stale header, wrong emitter, reverted tx, and forged proofs", () => {
    const { header, input, policy } = buildBlockFixture();

    expect(verifySourceTxInclusion(input, undefined, policy).reason).toBe("HEADER_NOT_FOUND");
    expect(
      verifySourceTxInclusion(input, header, { ...policy, latestAttestedBlock: 505 }).reason,
    ).toBe("HEADER_NOT_FINALIZED");
    expect(
      verifySourceTxInclusion(input, header, { ...policy, currentTimestampSec: 1_800_200_000 }).reason,
    ).toBe("HEADER_STALE");
    expect(
      verifySourceTxInclusion(
        { ...input, sourceEmitter: "0x6666666666666666666666666666666666666666" },
        header,
        policy,
      ).reason,
    ).toBe("UNAUTHORIZED_EMITTER");
    expect(verifySourceTxInclusion({ ...input, txStatus: 0 }, header, policy).reason).toBe(
      "SOURCE_TX_REVERTED",
    );
    expect(
      verifySourceTxInclusion(
        { ...input, txHash: ("0x" + "ff".repeat(32)) as `0x${string}` },
        header,
        policy,
      ).reason,
    ).toBe("INVALID_TX_PROOF");
    expect(
      verifySourceTxInclusion(
        { ...input, payloadHash: ("0x" + "ee".repeat(32)) as `0x${string}` },
        header,
        policy,
      ).reason,
    ).toBe("INVALID_RECEIPT_PROOF");
  });
});
