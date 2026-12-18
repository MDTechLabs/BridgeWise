import { BridgeWiseDomain, CanonicalBridgeMessage } from "../message-hashing/types";

/**
 * Untrusted transport metadata supplied by a relayer or RPC endpoint.
 * MUST NEVER influence message hashing, domain separation, or authorization.
 */
export interface RelayerTransportMetadata {
  relayerAddress: string;
  rpcEndpoint?: string;
  transportNonce?: number;
  receivedAtMs?: number;
  transportSignature?: string;
}

/**
 * Envelope delivered over the transport layer pairing untrusted transport metadata
 * with a canonical message and cryptographic authorization evidence.
 */
export interface RelayedMessageEnvelope {
  transport: RelayerTransportMetadata;
  domain: BridgeWiseDomain;
  message: CanonicalBridgeMessage;
  payloadHex: string;
  epoch: number;
  /** Signer addresses recovered independently from quorum signatures. */
  recoveredSigners: string[];
  sourceBlockNumber: number;
}

export interface AuthorizationContext {
  expectedTargetChainId: bigint;
  expectedBridgeAddress: string;
  activeEpoch: number;
  validEpochs: Record<
    number,
    {
      validators: string[];
      threshold: number;
      validUntilSec?: number;
    }
  >;
  equivocatedValidators: string[];
  finalizedSourceBlock: number;
  requiredConfirmations: number;
  currentTimestampSec: number;
  consumedMessageIds: Set<string>;
  expectedNonceBySender: Record<string, bigint>;
}

export type SeparationRejectReason =
  | "OK"
  | "INVALID_DOMAIN"
  | "MESSAGE_ID_MISMATCH"
  | "PAYLOAD_HASH_MISMATCH"
  | "MESSAGE_EXPIRED"
  | "REPLAYED_MESSAGE"
  | "NONCE_MISMATCH"
  | "INSUFFICIENT_FINALITY"
  | "INVALID_OR_EXPIRED_EPOCH"
  | "NON_ASCENDING_OR_DUPLICATE_SIGNERS"
  | "QUORUM_NOT_MET";

export interface SeparatedAuthorizationResult {
  authorized: boolean;
  reason: SeparationRejectReason;
  digest?: `0x${string}`;
  messageId?: `0x${string}`;
  /** Diagnostic note; never contains private keys or sensitive secrets. */
  diagnostic: string;
}
