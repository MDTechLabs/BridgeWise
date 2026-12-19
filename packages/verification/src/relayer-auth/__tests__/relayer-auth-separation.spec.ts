import {
  deriveCanonicalMessageId,
  hashCanonicalPayload,
} from "../../message-hashing/hasher";
import { evaluateSeparatedAuthorization } from "../separator";
import { AuthorizationContext, RelayedMessageEnvelope } from "../types";

const BRIDGE = "0x000000000000000000000000000000000000BEEF";
const SENDER = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const VAL_1 = "0x00000000000000000000000000000000000000A1";
const VAL_2 = "0x00000000000000000000000000000000000000B2";
const VAL_3 = "0x00000000000000000000000000000000000000C3";

function makeFixture(): { envelope: RelayedMessageEnvelope; ctx: AuthorizationContext } {
  const payloadHex = "0x12345678";
  const payloadHash = hashCanonicalPayload(payloadHex);
  const messageId = deriveCanonicalMessageId(1n, 31337n, SENDER, 0n);

  const envelope: RelayedMessageEnvelope = {
    transport: {
      relayerAddress: "0x9999999999999999999999999999999999999999",
      rpcEndpoint: "https://untrusted-rpc.example",
      transportNonce: 1,
    },
    domain: {
      name: "BridgeWise",
      version: "1",
      sourceChainId: 1n,
      targetChainId: 31337n,
      bridgeAddress: BRIDGE,
    },
    message: {
      messageId,
      sender: SENDER,
      recipient: RECIPIENT,
      token: TOKEN,
      amount: 1000n,
      nonce: 0n,
      deadline: 2_000_000_000n,
      payloadHash,
    },
    payloadHex,
    epoch: 1,
    recoveredSigners: [VAL_1, VAL_2],
    sourceBlockNumber: 100,
  };

  const ctx: AuthorizationContext = {
    expectedTargetChainId: 31337n,
    expectedBridgeAddress: BRIDGE,
    activeEpoch: 1,
    validEpochs: {
      1: { validators: [VAL_1, VAL_2, VAL_3], threshold: 2 },
    },
    equivocatedValidators: [],
    finalizedSourceBlock: 120,
    requiredConfirmations: 12,
    currentTimestampSec: 1_800_000_000,
    consumedMessageIds: new Set(),
    expectedNonceBySender: { [`1:${SENDER.toLowerCase()}`]: 0n },
  };

  return { envelope, ctx };
}

describe("Relayer transport identity separation (TypeScript)", () => {
  it("produces identical digest and authorization regardless of relayer transport identity", () => {
    const { envelope, ctx } = makeFixture();
    const r1 = evaluateSeparatedAuthorization(envelope, ctx);
    const r2 = evaluateSeparatedAuthorization(
      {
        ...envelope,
        transport: {
          relayerAddress: "0xDEAD000000000000000000000000000000000001",
          rpcEndpoint: "https://another-relayer.example",
          transportNonce: 999,
          transportSignature: "0x00",
        },
      },
      ctx,
    );

    expect(r1.authorized).toBe(true);
    expect(r2.authorized).toBe(true);
    expect(r1.digest).toBe(r2.digest);
    expect(r1.messageId).toBe(r2.messageId);
  });

  it("rejects insufficient finality, equivocated validators, expired epoch, and replayed messages", () => {
    const { envelope, ctx } = makeFixture();

    expect(
      evaluateSeparatedAuthorization(envelope, { ...ctx, finalizedSourceBlock: 105 }).reason,
    ).toBe("INSUFFICIENT_FINALITY");

    expect(
      evaluateSeparatedAuthorization(envelope, { ...ctx, equivocatedValidators: [VAL_1] }).reason,
    ).toBe("QUORUM_NOT_MET");

    expect(
      evaluateSeparatedAuthorization(envelope, {
        ...ctx,
        activeEpoch: 2,
        validEpochs: {
          1: { validators: [VAL_1, VAL_2, VAL_3], threshold: 2, validUntilSec: 1_700_000_000 },
          2: { validators: [VAL_3], threshold: 1 },
        },
      }).reason,
    ).toBe("INVALID_OR_EXPIRED_EPOCH");

    const consumed = new Set([envelope.message.messageId.toLowerCase()]);
    expect(
      evaluateSeparatedAuthorization(envelope, { ...ctx, consumedMessageIds: consumed }).reason,
    ).toBe("REPLAYED_MESSAGE");
  });
});
