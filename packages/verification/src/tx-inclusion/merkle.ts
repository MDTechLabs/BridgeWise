/**
 * Domain-separated binary Merkle tree & proof builder/verifier matching
 * `SourceTxInclusionVerifier.sol` byte-for-byte.
 *
 * Leaf hash:     keccak256(0x00 || rawLeaf)
 * Internal node: keccak256(0x01 || left || right)
 */

import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  keccak256Bytes,
  keccak256Utf8,
} from "../message-hashing/keccak256";
import { encodeAddress, encodeBytes32, encodeUint256, encodeWords } from "../message-hashing/abi";

export const MERKLE_LEAF_PREFIX = new Uint8Array([0x00]);
export const MERKLE_NODE_PREFIX = new Uint8Array([0x01]);
export const TX_LEAF_TAG = keccak256Utf8("BridgeWise.SourceTxLeaf.v1");
export const RECEIPT_LOG_LEAF_TAG = keccak256Utf8("BridgeWise.SourceReceiptLogLeaf.v1");

export function computeTxLeaf(
  sourceChainId: bigint | number,
  sourceBlockNumber: number,
  txHash: string,
  txIndex: number,
): `0x${string}` {
  const raw = keccak256Bytes(
    encodeWords([
      encodeBytes32(TX_LEAF_TAG),
      encodeUint256(sourceChainId),
      encodeUint256(sourceBlockNumber),
      encodeBytes32(txHash),
      encodeUint256(txIndex),
    ]),
  );
  return bytesToHex(keccak256Bytes(concatBytes(MERKLE_LEAF_PREFIX, raw)));
}

export function computeReceiptLogLeaf(params: {
  sourceChainId: bigint | number;
  sourceBlockNumber: number;
  txHash: string;
  txIndex: number;
  logIndex: number;
  sourceEmitter: string;
  txStatus: number;
  messageId: string;
  payloadHash: string;
}): `0x${string}` {
  const raw = keccak256Bytes(
    encodeWords([
      encodeBytes32(RECEIPT_LOG_LEAF_TAG),
      encodeUint256(params.sourceChainId),
      encodeUint256(params.sourceBlockNumber),
      encodeBytes32(params.txHash),
      encodeUint256(params.txIndex),
      encodeUint256(params.logIndex),
      encodeAddress(params.sourceEmitter),
      encodeUint256(params.txStatus),
      encodeBytes32(params.messageId),
      encodeBytes32(params.payloadHash),
    ]),
  );
  return bytesToHex(keccak256Bytes(concatBytes(MERKLE_LEAF_PREFIX, raw)));
}

export function hashMerkleNode(left: string, right: string): `0x${string}` {
  return bytesToHex(
    keccak256Bytes(concatBytes(MERKLE_NODE_PREFIX, hexToBytes(left), hexToBytes(right))),
  );
}

/**
 * Builds a power-of-two padded binary Merkle tree (padding with 0x00..00 leaves)
 * so every leaf at index `i` has an unambiguous indexed bit-path proof.
 */
export function buildIndexedMerkleTree(leaves: `0x${string}`[]): {
  root: `0x${string}`;
  getProof: (index: number) => `0x${string}`[];
} {
  if (leaves.length === 0) {
    throw new Error("Cannot build Merkle tree with zero leaves");
  }

  let size = 1;
  while (size < leaves.length) size <<= 1;

  const ZERO_LEAF = ("0x" + "00".repeat(32)) as `0x${string}`;
  const layers: `0x${string}`[][] = [];
  const baseLayer: `0x${string}`[] = [];
  for (let i = 0; i < size; i++) {
    baseLayer.push(i < leaves.length ? leaves[i] : ZERO_LEAF);
  }
  layers.push(baseLayer);

  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: `0x${string}`[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(hashMerkleNode(prev[i], prev[i + 1]));
    }
    layers.push(next);
  }

  const root = layers[layers.length - 1][0];

  const getProof = (index: number): `0x${string}`[] => {
    if (index < 0 || index >= leaves.length) {
      throw new Error(`Leaf index ${index} out of bounds [0, ${leaves.length})`);
    }
    const proof: `0x${string}`[] = [];
    let idx = index;
    for (let level = 0; level < layers.length - 1; level++) {
      const siblingIdx = (idx & 1) === 0 ? idx + 1 : idx - 1;
      proof.push(layers[level][siblingIdx]);
      idx >>= 1;
    }
    return proof;
  };

  return { root, getProof };
}

export function verifyIndexedMerkleProof(
  leaf: string,
  index: number,
  proof: string[],
  expectedRoot: string,
): boolean {
  if (index < 0 || proof.length > 32) return false;
  let computed = leaf.toLowerCase();
  let idx = index;
  for (let i = 0; i < proof.length; i++) {
    const sibling = proof[i].toLowerCase();
    computed = (idx & 1) === 0 ? hashMerkleNode(computed, sibling) : hashMerkleNode(sibling, computed);
    idx >>= 1;
  }
  if (idx !== 0) return false;
  return computed.toLowerCase() === expectedRoot.toLowerCase();
}
