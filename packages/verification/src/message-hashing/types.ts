/**
 * Canonical types for BridgeWise EIP-712 message hashing (v1).
 * Matches `docs/SIGNATURE_SPECIFICATION.md` and `CanonicalMessageHasher.sol`.
 */

export interface BridgeWiseDomain {
  /** Fixed literal "BridgeWise". */
  name: string;
  /** Fixed literal "1". */
  version: string;
  /** Origin chain ID (EIP-155 or BridgeWise synthetic ID). */
  sourceChainId: bigint | string | number;
  /** Target execution chain ID. */
  targetChainId: bigint | string | number;
  /** Verifier contract address on the target chain. */
  bridgeAddress: string;
}

export interface CanonicalBridgeMessage {
  /** Canonical messageId = keccak256(abi.encode(sourceChainId, targetChainId, sender, nonce)). */
  messageId: string;
  /** Origin-chain initiator address. */
  sender: string;
  /** Target-chain beneficiary address. */
  recipient: string;
  /** Target-chain token address (address(0) for native token). */
  token: string;
  /** Transfer amount in target-chain token base units. */
  amount: bigint | string | number;
  /** Strictly monotonic per-(sourceChainId, sender) nonce. */
  nonce: bigint | string | number;
  /** Unix timestamp deadline (seconds). */
  deadline: bigint | string | number;
  /** keccak256(payloadBytes). */
  payloadHash: string;
}

export interface MessageHashResult {
  messageId: `0x${string}`;
  payloadHash: `0x${string}`;
  domainSeparator: `0x${string}`;
  structHash: `0x${string}`;
  digest: `0x${string}`;
}
