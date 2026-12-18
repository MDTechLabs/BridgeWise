import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const vectorsUrl = new URL('./vectors/canonical-message-hashing-vectors.json', import.meta.url);
const suite = JSON.parse(readFileSync(fileURLToPath(vectorsUrl), 'utf8'));

function packSignatures(sigs: Array<{ r: string; s: string; v: number }>): string {
  let packed = '0x';
  for (const sig of sigs) {
    packed += sig.r.slice(2) + sig.s.slice(2) + sig.v.toString(16).padStart(2, '0');
  }
  return packed;
}

describe('CanonicalMessageHasher — Cross-Language Test Vectors (Solidity)', function () {
  async function deploy() {
    const Factory = await ethers.getContractFactory('CanonicalMessageHasher');
    const hasher = await Factory.deploy();
    await hasher.waitForDeployment();
    return { hasher };
  }

  it('matches all normative EIP-712 typehashes and domain constants', async function () {
    const { hasher } = await deploy();
    expect(await hasher.DOMAIN_NAME_HASH()).to.equal(suite.constants.domainNameHash);
    expect(await hasher.DOMAIN_VERSION_HASH()).to.equal(suite.constants.domainVersionHash);
    expect(await hasher.BRIDGEWISE_DOMAIN_TYPEHASH()).to.equal(
      suite.constants.bridgeWiseDomainTypehash,
    );
    expect(await hasher.BRIDGE_MESSAGE_TYPEHASH()).to.equal(
      suite.constants.bridgeMessageTypehash,
    );
  });

  for (const vector of suite.vectors) {
    it(`reproduces vector '${vector.id}' byte-for-byte on-chain and verifies quorum signatures`, async function () {
      const { hasher } = await deploy();

      const payloadHash = await hasher.hashPayload(vector.payloadHex);
      expect(payloadHash).to.equal(vector.expected.payloadHash);

      const messageId = await hasher.deriveMessageId(
        BigInt(vector.domain.sourceChainId),
        BigInt(vector.domain.targetChainId),
        vector.message.sender,
        BigInt(vector.message.nonce),
      );
      expect(messageId).to.equal(vector.expected.messageId);

      const domainSep = await hasher.computeDomainSeparator(
        BigInt(vector.domain.sourceChainId),
        BigInt(vector.domain.targetChainId),
        vector.domain.bridgeAddress,
      );
      expect(domainSep).to.equal(vector.expected.domainSeparator);

      const msgStruct = {
        messageId: vector.message.messageId,
        sender: vector.message.sender,
        recipient: vector.message.recipient,
        token: vector.message.token,
        amount: BigInt(vector.message.amount),
        nonce: BigInt(vector.message.nonce),
        deadline: BigInt(vector.message.deadline),
        payloadHash: vector.message.payloadHash,
      };
      const domainStruct = {
        sourceChainId: BigInt(vector.domain.sourceChainId),
        targetChainId: BigInt(vector.domain.targetChainId),
        bridgeAddress: vector.domain.bridgeAddress,
      };

      const structHash = await hasher.hashBridgeMessage(msgStruct);
      expect(structHash).to.equal(vector.expected.structHash);

      const [digest, outDomainSep, outStructHash] = await hasher.verifyAndHashMessage(
        domainStruct,
        msgStruct,
        vector.payloadHex,
      );
      expect(outDomainSep).to.equal(vector.expected.domainSeparator);
      expect(outStructHash).to.equal(vector.expected.structHash);
      expect(digest).to.equal(vector.expected.digest);

      // Verify committed ordered quorum signatures
      const recovered = await hasher.verifyQuorumSignatures(
        digest,
        packSignatures(vector.signatures),
        suite.validators,
        suite.threshold,
      );
      expect(recovered).to.deep.equal(suite.validators);
    });
  }

  it('rejects negative vectors: tampered payload, wrong domain, high-s malleability, reordered/duplicate signers, and insufficient quorum', async function () {
    const { hasher } = await deploy();
    const std = suite.vectors[0];
    const msgStruct = {
      messageId: std.message.messageId,
      sender: std.message.sender,
      recipient: std.message.recipient,
      token: std.message.token,
      amount: BigInt(std.message.amount),
      nonce: BigInt(std.message.nonce),
      deadline: BigInt(std.message.deadline),
      payloadHash: std.message.payloadHash,
    };
    const domainStruct = {
      sourceChainId: BigInt(std.domain.sourceChainId),
      targetChainId: BigInt(std.domain.targetChainId),
      bridgeAddress: std.domain.bridgeAddress,
    };

    // Tampered payload
    await expect(
      hasher.verifyAndHashMessage(
        domainStruct,
        msgStruct,
        suite.negativeVectors.tamperedPayloadHex,
      ),
    ).to.be.revertedWithCustomError(hasher, 'PayloadHashMismatch');

    // Wrong targetChainId -> messageId mismatch
    await expect(
      hasher.verifyAndHashMessage(
        {
          ...domainStruct,
          targetChainId: BigInt(suite.negativeVectors.wrongTargetChainId),
        },
        msgStruct,
        std.payloadHex,
      ),
    ).to.be.revertedWithCustomError(hasher, 'MessageIdMismatch');

    // Same-chain domain rejected
    await expect(
      hasher.computeDomainSeparator(1n, 1n, std.domain.bridgeAddress),
    ).to.be.revertedWithCustomError(hasher, 'SameChainDomain');

    // High-s malleable signature rejected (EIP-2)
    const highSBundle = packSignatures([
      suite.negativeVectors.malleableHighS,
      std.signatures[1],
    ]);
    await expect(
      hasher.verifyQuorumSignatures(
        std.expected.digest,
        highSBundle,
        suite.validators,
        suite.threshold,
      ),
    ).to.be.revertedWithCustomError(hasher, 'MalleableSignatureS');

    // Reordered (descending) signers rejected
    const reversed = packSignatures([...std.signatures].reverse());
    await expect(
      hasher.verifyQuorumSignatures(
        std.expected.digest,
        reversed,
        suite.validators,
        suite.threshold,
      ),
    ).to.be.revertedWithCustomError(hasher, 'NonAscendingOrDuplicateSigner');

    // Duplicate signer rejected
    const duplicated = packSignatures([std.signatures[0], std.signatures[0]]);
    await expect(
      hasher.verifyQuorumSignatures(
        std.expected.digest,
        duplicated,
        suite.validators,
        suite.threshold,
      ),
    ).to.be.revertedWithCustomError(hasher, 'NonAscendingOrDuplicateSigner');

    // Below threshold rejected
    const single = packSignatures([std.signatures[0]]);
    await expect(
      hasher.verifyQuorumSignatures(
        std.expected.digest,
        single,
        suite.validators,
        suite.threshold,
      ),
    ).to.be.revertedWithCustomError(hasher, 'InsufficientQuorum');
  });
});
