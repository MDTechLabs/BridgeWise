/**
 * Normative TypeScript implementation of BridgeWise v1 canonical message hashing.
 * Matches `docs/SIGNATURE_SPECIFICATION.md` and `CanonicalMessageHasher.sol` byte-for-byte.
 */

import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  keccak256Bytes,
  keccak256Hex,
  keccak256Utf8,
} from "./keccak256";
import { encodeAddress, encodeBytes32, encodeUint256, encodeWords } from "./abi";
import { BridgeWiseDomain, CanonicalBridgeMessage, MessageHashResult } from "./types";

export const CANONICAL_DOMAIN_NAME = "BridgeWise";
export const CANONICAL_DOMAIN_VERSION = "1";

export const DOMAIN_NAME_HASH = keccak256Utf8(CANONICAL_DOMAIN_NAME);
export const DOMAIN_VERSION_HASH = keccak256Utf8(CANONICAL_DOMAIN_VERSION);

export const BRIDGEWISE_DOMAIN_TYPEHASH = keccak256Utf8(
  "BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)",
);

export const BRIDGE_MESSAGE_TYPEHASH = keccak256Utf8(
  "BridgeMessage(bytes32 messageId,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)",
);

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

/**
 * Derive canonical messageId = keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce)).
 */
export function deriveCanonicalMessageId(
  sourceChainId: bigint | string | number,
  targetChainId: bigint | string | number,
  sender: string,
  nonce: bigint | string | number,
): `0x${string}` {
  const encoded = encodeWords([
    encodeUint256(sourceChainId),
    encodeUint256(targetChainId),
    encodeAddress(sender),
    encodeUint256(nonce),
  ]);
  return bytesToHex(keccak256Bytes(encoded));
}

/**
 * Compute payloadHash = keccak256(payloadHex).
 */
export function hashCanonicalPayload(payloadHex: string): `0x${string}` {
  return keccak256Hex(payloadHex);
}

/**
 * Compute EIP-712 domain separator for `BridgeWiseDomain`.
 */
export function computeBridgeWiseDomainSeparator(domain: BridgeWiseDomain): `0x${string}` {
  const src = BigInt(domain.sourceChainId);
  const dst = BigInt(domain.targetChainId);
  if (domain.name !== CANONICAL_DOMAIN_NAME) {
    throw new Error(`domain name must be "${CANONICAL_DOMAIN_NAME}"`);
  }
  if (domain.version !== CANONICAL_DOMAIN_VERSION) {
    throw new Error(`domain version must be "${CANONICAL_DOMAIN_VERSION}"`);
  }
  if (src <= 0n || dst <= 0n) {
    throw new Error("Chain IDs must be positive");
  }
  if (src === dst) {
    throw new Error(`sourceChainId and targetChainId must differ (both ${src.toString()})`);
  }
  if (domain.bridgeAddress.toLowerCase() === ZERO_ADDRESS) {
    throw new Error("bridgeAddress must be non-zero");
  }

  const encoded = encodeWords([
    encodeBytes32(BRIDGEWISE_DOMAIN_TYPEHASH),
    encodeBytes32(DOMAIN_NAME_HASH),
    encodeBytes32(DOMAIN_VERSION_HASH),
    encodeUint256(src),
    encodeUint256(dst),
    encodeAddress(domain.bridgeAddress),
  ]);
  return bytesToHex(keccak256Bytes(encoded));
}

/**
 * Compute EIP-712 hashStruct(BridgeMessage).
 */
export function hashBridgeMessageStruct(message: CanonicalBridgeMessage): `0x${string}` {
  const encoded = encodeWords([
    encodeBytes32(BRIDGE_MESSAGE_TYPEHASH),
    encodeBytes32(message.messageId),
    encodeAddress(message.sender),
    encodeAddress(message.recipient),
    encodeAddress(message.token),
    encodeUint256(message.amount),
    encodeUint256(message.nonce),
    encodeUint256(message.deadline),
    encodeBytes32(message.payloadHash),
  ]);
  return bytesToHex(keccak256Bytes(encoded));
}

/**
 * Compute final EIP-712 digest = keccak256(0x1901 || domainSeparator || structHash).
 */
export function computeCanonicalMessageDigest(
  domain: BridgeWiseDomain,
  message: CanonicalBridgeMessage,
  payloadHex?: string,
): MessageHashResult {
  const expectedMessageId = deriveCanonicalMessageId(
    domain.sourceChainId,
    domain.targetChainId,
    message.sender,
    message.nonce,
  );
  if (expectedMessageId.toLowerCase() !== message.messageId.toLowerCase()) {
    throw new Error(
      `messageId mismatch: expected ${expectedMessageId}, got ${message.messageId}`,
    );
  }

  const computedPayloadHash =
    payloadHex !== undefined
      ? hashCanonicalPayload(payloadHex)
      : (message.payloadHash.toLowerCase() as `0x${string}`);

  if (computedPayloadHash.toLowerCase() !== message.payloadHash.toLowerCase()) {
    throw new Error(
      `payloadHash mismatch: expected ${computedPayloadHash}, got ${message.payloadHash}`,
    );
  }

  const domainSeparator = computeBridgeWiseDomainSeparator(domain);
  const structHash = hashBridgeMessageStruct(message);
  const prefix = new Uint8Array([0x19, 0x01]);
  const digest = bytesToHex(
    keccak256Bytes(concatBytes(prefix, hexToBytes(domainSeparator), hexToBytes(structHash))),
  );

  return {
    messageId: expectedMessageId,
    payloadHash: computedPayloadHash,
    domainSeparator,
    structHash,
    digest,
  };
}
