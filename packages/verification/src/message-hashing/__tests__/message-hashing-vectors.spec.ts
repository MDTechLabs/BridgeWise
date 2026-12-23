import fs from "node:fs";
import path from "node:path";
import {
  BRIDGEWISE_DOMAIN_TYPEHASH,
  BRIDGE_MESSAGE_TYPEHASH,
  DOMAIN_NAME_HASH,
  DOMAIN_VERSION_HASH,
  computeBridgeWiseDomainSeparator,
  computeCanonicalMessageDigest,
  deriveCanonicalMessageId,
  hashBridgeMessageStruct,
  hashCanonicalPayload,
} from "../hasher";

const VECTORS_PATH = path.resolve(
  __dirname,
  "../../../../../test/bridge/message-hashing/vectors/canonical-message-hashing-vectors.json",
);
const suite = JSON.parse(fs.readFileSync(VECTORS_PATH, "utf8"));

describe("Cross-language canonical message hashing vectors (TypeScript)", () => {
  it("matches all normative EIP-712 typehashes and domain constants", () => {
    expect(DOMAIN_NAME_HASH).toBe(suite.constants.domainNameHash);
    expect(DOMAIN_VERSION_HASH).toBe(suite.constants.domainVersionHash);
    expect(BRIDGEWISE_DOMAIN_TYPEHASH).toBe(suite.constants.bridgeWiseDomainTypehash);
    expect(BRIDGE_MESSAGE_TYPEHASH).toBe(suite.constants.bridgeMessageTypehash);
  });

  it.each(suite.vectors.map((v: any): [string, any] => [v.id, v]) as [string, any][])(
    "reproduces vector '%s' byte-for-byte",
    (_id: string, vector: any) => {
      const payloadHash = hashCanonicalPayload(vector.payloadHex);
      expect(payloadHash).toBe(vector.expected.payloadHash);

      const messageId = deriveCanonicalMessageId(
        vector.domain.sourceChainId,
        vector.domain.targetChainId,
        vector.message.sender,
        vector.message.nonce,
      );
      expect(messageId).toBe(vector.expected.messageId);

      const domainSeparator = computeBridgeWiseDomainSeparator(vector.domain);
      expect(domainSeparator).toBe(vector.expected.domainSeparator);

      const structHash = hashBridgeMessageStruct(vector.message);
      expect(structHash).toBe(vector.expected.structHash);

      const full = computeCanonicalMessageDigest(vector.domain, vector.message, vector.payloadHex);
      expect(full.digest).toBe(vector.expected.digest);
      expect(full.domainSeparator).toBe(vector.expected.domainSeparator);
      expect(full.structHash).toBe(vector.expected.structHash);
    },
  );

  it("enforces domain separation across reverse lanes and sibling deployments", () => {
    const std = suite.vectors.find((v: any) => v.id === "standard-erc20-transfer");
    const rev = suite.vectors.find((v: any) => v.id === "reverse-lane-domain-separation");
    const sib = suite.vectors.find((v: any) => v.id === "sibling-deployment-isolation");

    expect(std.expected.domainSeparator).not.toBe(rev.expected.domainSeparator);
    expect(std.expected.messageId).not.toBe(rev.expected.messageId);
    expect(std.expected.digest).not.toBe(rev.expected.digest);

    expect(std.expected.domainSeparator).not.toBe(sib.expected.domainSeparator);
    expect(std.expected.digest).not.toBe(sib.expected.digest);
  });

  it("rejects tampered payload, tampered messageId, and same-chain domains", () => {
    const std = suite.vectors[0];
    expect(() =>
      computeCanonicalMessageDigest(std.domain, std.message, suite.negativeVectors.tamperedPayloadHex),
    ).toThrow(/payloadHash mismatch/);

    expect(() =>
      computeCanonicalMessageDigest(
        { ...std.domain, targetChainId: suite.negativeVectors.wrongTargetChainId },
        std.message,
        std.payloadHex,
      ),
    ).toThrow(/messageId mismatch/);

    expect(() =>
      computeBridgeWiseDomainSeparator({
        ...std.domain,
        sourceChainId: "1",
        targetChainId: "1",
      }),
    ).toThrow(/must differ/);
  });

  it("rejects non-canonical domain name and version values", () => {
    const std = suite.vectors[0];
    expect(() =>
      computeBridgeWiseDomainSeparator({ ...std.domain, name: "OtherBridge" }),
    ).toThrow(/domain name must be/);
    expect(() =>
      computeBridgeWiseDomainSeparator({ ...std.domain, version: "2" }),
    ).toThrow(/domain version must be/);
  });
});
