import {
  computeCanonicalMessageDigest,
  deriveCanonicalMessageId,
  hashCanonicalPayload,
} from "../message-hashing/hasher";
import {
  AuthorizationContext,
  RelayedMessageEnvelope,
  SeparatedAuthorizationResult,
} from "./types";

/**
 * Strips all relayer transport identity fields and evaluates message authorization
 * purely from canonical message fields, domain binding, finality depth, replay/nonce
 * state, and validator epoch quorum.
 *
 * Guarantees that changing `envelope.transport` (relayerAddress, rpcEndpoint, etc.)
 * produces the EXACT same digest and authorization outcome.
 */
export function evaluateSeparatedAuthorization(
  envelope: RelayedMessageEnvelope,
  ctx: AuthorizationContext,
): SeparatedAuthorizationResult {
  // Deliberately do NOT read `envelope.transport` anywhere in authorization logic.
  const { domain, message, payloadHex, epoch, recoveredSigners, sourceBlockNumber } = envelope;

  // 1. Domain checks
  const srcChain = BigInt(domain.sourceChainId);
  const dstChain = BigInt(domain.targetChainId);
  if (
    srcChain <= 0n ||
    dstChain !== ctx.expectedTargetChainId ||
    srcChain === dstChain ||
    domain.bridgeAddress.toLowerCase() !== ctx.expectedBridgeAddress.toLowerCase()
  ) {
    return {
      authorized: false,
      reason: "INVALID_DOMAIN",
      diagnostic: "Domain does not match expected target chain or canonical bridge address",
    };
  }

  // 2. Canonical messageId and payloadHash
  const expectedId = deriveCanonicalMessageId(srcChain, dstChain, message.sender, message.nonce);
  if (expectedId.toLowerCase() !== message.messageId.toLowerCase()) {
    return {
      authorized: false,
      reason: "MESSAGE_ID_MISMATCH",
      diagnostic: "Supplied messageId does not match canonical derivation",
    };
  }

  const computedPayloadHash = hashCanonicalPayload(payloadHex);
  if (computedPayloadHash.toLowerCase() !== message.payloadHash.toLowerCase()) {
    return {
      authorized: false,
      reason: "PAYLOAD_HASH_MISMATCH",
      diagnostic: "Supplied payload bytes do not match message payloadHash",
    };
  }

  // 3. Deadline check
  if (BigInt(ctx.currentTimestampSec) >= BigInt(message.deadline)) {
    return {
      authorized: false,
      reason: "MESSAGE_EXPIRED",
      diagnostic: "Message deadline has elapsed",
    };
  }

  // 4. Persistent replay & monotonic nonce check
  if (ctx.consumedMessageIds.has(expectedId.toLowerCase())) {
    return {
      authorized: false,
      reason: "REPLAYED_MESSAGE",
      diagnostic: "MessageId was already consumed",
    };
  }
  const senderKey = `${srcChain.toString()}:${message.sender.toLowerCase()}`;
  const expectedNonce = ctx.expectedNonceBySender[senderKey] ?? 0n;
  if (BigInt(message.nonce) !== expectedNonce) {
    return {
      authorized: false,
      reason: "NONCE_MISMATCH",
      diagnostic: `Expected nonce ${expectedNonce.toString()} for sender`,
    };
  }

  // 5. Finality check
  if (
    sourceBlockNumber <= 0 ||
    ctx.finalizedSourceBlock < sourceBlockNumber ||
    ctx.finalizedSourceBlock - sourceBlockNumber < ctx.requiredConfirmations
  ) {
    return {
      authorized: false,
      reason: "INSUFFICIENT_FINALITY",
      diagnostic: "Source block has not reached required finality confirmations",
    };
  }

  // 6. Validator epoch & overlap check (never mix epochs)
  const epochCfg = ctx.validEpochs[epoch];
  if (!epochCfg) {
    return {
      authorized: false,
      reason: "INVALID_OR_EXPIRED_EPOCH",
      diagnostic: "Unknown validator epoch",
    };
  }
  if (epoch !== ctx.activeEpoch) {
    if (epochCfg.validUntilSec === undefined || ctx.currentTimestampSec > epochCfg.validUntilSec) {
      return {
        authorized: false,
        reason: "INVALID_OR_EXPIRED_EPOCH",
        diagnostic: "Outgoing validator epoch overlap window has expired",
      };
    }
  }

  // 7. Strict ascending signer order, duplicate rejection, and equivocation exclusion
  const epochSet = new Set(epochCfg.validators.map((v) => v.toLowerCase()));
  const equivocatedSet = new Set(ctx.equivocatedValidators.map((v) => v.toLowerCase()));

  let prevBigInt = 0n;
  let validCount = 0;
  for (const signer of recoveredSigners) {
    const normalized = signer.toLowerCase();
    const signerBigInt = BigInt(normalized);
    if (signerBigInt <= prevBigInt) {
      return {
        authorized: false,
        reason: "NON_ASCENDING_OR_DUPLICATE_SIGNERS",
        diagnostic: "Signers must be strictly ascending without duplicates",
      };
    }
    prevBigInt = signerBigInt;

    if (epochSet.has(normalized) && !equivocatedSet.has(normalized)) {
      validCount += 1;
    }
  }

  if (validCount < epochCfg.threshold) {
    return {
      authorized: false,
      reason: "QUORUM_NOT_MET",
      diagnostic: `Valid epoch signers (${validCount}) below threshold (${epochCfg.threshold})`,
    };
  }

  const { digest } = computeCanonicalMessageDigest(domain, message, payloadHex);
  return {
    authorized: true,
    reason: "OK",
    digest,
    messageId: expectedId,
    diagnostic: "Authorized independently of relayer transport identity",
  };
}
