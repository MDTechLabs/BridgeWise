import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { network } from 'hardhat';
import { ethers } from 'ethers';

const { ethers: hhEthers } = await network.connect();

const vectorsUrl = new URL('./vectors/proof-versioning-vectors.json', import.meta.url);
const vectors = JSON.parse(readFileSync(fileURLToPath(vectorsUrl), 'utf8'));

interface VersionedMessage {
  messageId: string;
  sourceChainId: bigint;
  targetChainId: bigint;
  sourceBlockNumber: bigint;
  sender: string;
  recipient: string;
  token: string;
  amount: bigint;
  nonce: bigint;
  deadline: bigint;
  payloadHash: string;
}

function encodeEnvelope(params: {
  version: number;
  proofType: number;
  flags?: number;
  payload: string;
}): string {
  const payloadBytes = ethers.getBytes(params.payload);
  const header = ethers.concat([
    '0x42575046', // "BWPF"
    ethers.toBeHex(params.version, 2),
    ethers.toBeHex(params.proofType, 1),
    ethers.toBeHex(params.flags ?? 0, 1),
    ethers.toBeHex(payloadBytes.length, 4),
  ]);
  return ethers.concat([header, payloadBytes]);
}

function packSortedSignatures(
  digest: string,
  wallets: ethers.Wallet[],
): string {
  const sorted = [...wallets].sort((a, b) =>
    BigInt(a.address) < BigInt(b.address) ? -1 : 1,
  );
  const parts = sorted.map((w) => {
    const sig = w.signingKey.sign(digest);
    return ethers.concat([sig.r, sig.s, ethers.toBeHex(sig.v, 1)]);
  });
  return ethers.concat(parts);
}

async function advanceTime(seconds: number): Promise<void> {
  await hhEthers.provider.send('evm_increaseTime', [seconds]);
  await hhEthers.provider.send('evm_mine', []);
}

describe('VersionedProofVerifier & Verifier Compatibility (#1625)', function () {
  const SOURCE_CHAIN = 10n;

  async function deployFixture() {
    const [admin, guardian, attester, relayer, sender, recipient, token] =
      await hhEthers.getSigners();

    const validators = [
      new ethers.Wallet(
        '0x7777777777777777777777777777777777777777777777777777777777777777',
      ),
      new ethers.Wallet(
        '0x8888888888888888888888888888888888888888888888888888888888888888',
      ),
      new ethers.Wallet(
        '0x9999999999999999999999999999999999999999999999999999999999999999',
      ),
    ];

    const VerifierFactory = await hhEthers.getContractFactory('VersionedProofVerifier');
    const verifier = await VerifierFactory.deploy(
      admin.address,
      guardian.address,
      validators.map((v) => v.address),
      2,
    );
    await verifier.waitForDeployment();

    const V1Factory = await hhEthers.getContractFactory('ProofFormatV1Adapter');
    const v1Adapter = await V1Factory.deploy();
    await v1Adapter.waitForDeployment();

    const V2Factory = await hhEthers.getContractFactory('ProofFormatV2Adapter');
    const v2Adapter = await V2Factory.deploy();
    await v2Adapter.waitForDeployment();

    await verifier.connect(admin).registerProofVersion(1, await v1Adapter.getAddress());
    await verifier.connect(admin).registerProofVersion(2, await v2Adapter.getAddress());

    await verifier.connect(admin).setCheckpointAttester(attester.address, true);
    await verifier.connect(admin).configureSourceChain(SOURCE_CHAIN, true, 5);
    await verifier.connect(attester).updateFinalizedSourceBlock(SOURCE_CHAIN, 1000);

    const net = await hhEthers.provider.getNetwork();
    const targetChainId = net.chainId;

    return {
      verifier,
      v1Adapter,
      v2Adapter,
      admin,
      guardian,
      attester,
      relayer,
      sender,
      recipient,
      token,
      validators,
      targetChainId,
    };
  }

  async function buildMessage(
    verifier: any,
    params: {
      sourceChainId: bigint;
      targetChainId: bigint;
      sourceBlockNumber: bigint;
      sender: string;
      recipient: string;
      token: string;
      amount: bigint;
      nonce: bigint;
    },
  ) {
    const latestBlock = await hhEthers.provider.getBlock('latest');
    const nowTs = BigInt(latestBlock!.timestamp);
    const data = ethers.hexlify(ethers.toUtf8Bytes(`versioned-msg-${params.nonce}`));
    const payloadHash = ethers.keccak256(data);
    const messageId = await verifier.deriveMessageId(
      params.sourceChainId,
      params.targetChainId,
      params.sender,
      params.nonce,
    );

    const message: VersionedMessage = {
      messageId,
      sourceChainId: params.sourceChainId,
      targetChainId: params.targetChainId,
      sourceBlockNumber: params.sourceBlockNumber,
      sender: params.sender,
      recipient: params.recipient,
      token: params.token,
      amount: params.amount,
      nonce: params.nonce,
      deadline: nowTs + 3600n,
      payloadHash,
    };
    return { message, data };
  }

  it('matches all cross-language canonical proof envelope test vectors (valid & malformed)', async function () {
    const { verifier } = await deployFixture();

    for (const v of vectors.validEnvelopes) {
      const parsed = await verifier.parseEnvelopeHeader(v.encoded);
      expect(Number(parsed.version)).to.equal(v.version);
      expect(Number(parsed.proofType)).to.equal(v.proofType);
      expect(Number(parsed.flags)).to.equal(v.flags);
      expect(Number(parsed.payloadLength)).to.equal(ethers.getBytes(v.payload).length);
    }

    for (const m of vectors.malformedEnvelopes) {
      await expect(verifier.parseEnvelopeHeader(m.encoded)).to.be.revertedWithCustomError(
        verifier,
        m.expectedSolidityError,
      );
    }
  });

  it('rejects adapter registration with mismatched proofFormatVersion handshake', async function () {
    const { verifier, v2Adapter, admin } = await deployFixture();

    // Try registering V2 adapter as version 3 -> must fail handshake
    await expect(
      verifier.connect(admin).registerProofVersion(3, await v2Adapter.getAddress()),
    ).to.be.revertedWithCustomError(verifier, 'AdapterVersionMismatch');
  });

  it('supports V1 and V2 concurrently, isolates their domains, and prevents cross-version replay', async function () {
    const {
      verifier,
      v1Adapter,
      v2Adapter,
      relayer,
      sender,
      recipient,
      token,
      validators,
      targetChainId,
    } = await deployFixture();

    const verifierAddr = await verifier.getAddress();

    // 1. Verify & consume message nonce 0 using V1
    const msg0 = await buildMessage(verifier, {
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 990n,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 1000n,
      nonce: 0n,
    });

    const digestV1 = await v1Adapter.computeDigestV1(verifierAddr, msg0.message);
    const sigsV1 = packSortedSignatures(digestV1, validators.slice(0, 2));
    const envV1 = encodeEnvelope({ version: 1, proofType: 1, flags: 0, payload: sigsV1 });

    // Cross-version confusion: V1 signatures wrapped in a V2 envelope MUST fail
    // (ecrecover over the different V2 domain yields random addresses -> UnsortedOrDuplicateSigner or QuorumNotMet)
    const stateRoot = ethers.keccak256(ethers.toUtf8Bytes('state-root-990'));
    const fakeV2Payload = ethers.concat([stateRoot, sigsV1]);
    const fakeEnvV2 = encodeEnvelope({ version: 2, proofType: 2, flags: 1, payload: fakeV2Payload });
    await expect(
      verifier.connect(relayer).verifyAndConsume(msg0.message, msg0.data, fakeEnvV2),
    ).to.revert(hhEthers);
    expect(await verifier.totalVerifiedMessages()).to.equal(0n);

    // Valid V1 succeeds
    await expect(verifier.connect(relayer).verifyAndConsume(msg0.message, msg0.data, envV1))
      .to.emit(verifier, 'VersionedProofVerified');
    expect(await verifier.verifiedCountByVersion(1)).to.equal(1n);

    // Cross-version replay: valid V2 proof for the ALREADY-CONSUMED nonce 0 MUST fail!
    const digestV2ForMsg0 = await v2Adapter.computeDigestV2(
      verifierAddr,
      msg0.message,
      2,
      1,
      stateRoot,
    );
    const sigsV2ForMsg0 = packSortedSignatures(digestV2ForMsg0, validators.slice(0, 2));
    const envV2ForMsg0 = encodeEnvelope({
      version: 2,
      proofType: 2,
      flags: 1,
      payload: ethers.concat([stateRoot, sigsV2ForMsg0]),
    });
    await expect(
      verifier.connect(relayer).verifyAndConsume(msg0.message, msg0.data, envV2ForMsg0),
    ).to.be.revertedWithCustomError(verifier, 'MessageAlreadyConsumed');

    // 2. Verify & consume message nonce 1 using V2
    const msg1 = await buildMessage(verifier, {
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 990n,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 2000n,
      nonce: 1n,
    });
    const digestV2 = await v2Adapter.computeDigestV2(verifierAddr, msg1.message, 2, 1, stateRoot);
    const sigsV2 = packSortedSignatures(digestV2, validators.slice(0, 2));
    const envV2 = encodeEnvelope({
      version: 2,
      proofType: 2,
      flags: 1,
      payload: ethers.concat([stateRoot, sigsV2]),
    });
    await expect(verifier.connect(relayer).verifyAndConsume(msg1.message, msg1.data, envV2))
      .to.emit(verifier, 'VersionedProofVerified');

    expect(await verifier.verifiedCountByVersion(2)).to.equal(1n);
    expect(await verifier.totalVerifiedMessages()).to.equal(2n);
  });

  it('enforces deprecation grace window, sunset rejection, and monotonic minAcceptedVersion floor', async function () {
    const {
      verifier,
      v1Adapter,
      admin,
      relayer,
      sender,
      recipient,
      token,
      validators,
      targetChainId,
    } = await deployFixture();

    const verifierAddr = await verifier.getAddress();
    const latestBlock = await hhEthers.provider.getBlock('latest');
    const graceDeadline = latestBlock!.timestamp + 120;

    // Deprecate V1 with 120s grace window
    await verifier.connect(admin).deprecateProofVersion(1, graceDeadline);

    // Within grace window: V1 still succeeds AND emits DeprecatedProofVersionUsed
    const msg0 = await buildMessage(verifier, {
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 990n,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 500n,
      nonce: 0n,
    });
    const digest0 = await v1Adapter.computeDigestV1(verifierAddr, msg0.message);
    const env0 = encodeEnvelope({
      version: 1,
      proofType: 1,
      payload: packSortedSignatures(digest0, validators.slice(0, 2)),
    });
    await expect(verifier.connect(relayer).verifyAndConsume(msg0.message, msg0.data, env0))
      .to.emit(verifier, 'DeprecatedProofVersionUsed');

    // After grace deadline expires: V1 MUST be rejected
    await advanceTime(125);
    const msg1 = await buildMessage(verifier, {
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 990n,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 500n,
      nonce: 1n,
    });
    const digest1 = await v1Adapter.computeDigestV1(verifierAddr, msg1.message);
    const env1 = encodeEnvelope({
      version: 1,
      proofType: 1,
      payload: packSortedSignatures(digest1, validators.slice(0, 2)),
    });
    await expect(
      verifier.connect(relayer).verifyAndConsume(msg1.message, msg1.data, env1),
    ).to.be.revertedWithCustomError(verifier, 'ProofVersionGraceExpired');

    // Raise minAcceptedVersion to 2 -> downgrading minAcceptedVersion back to 1 is forbidden
    await verifier.connect(admin).setMinAcceptedVersion(2);
    await expect(
      verifier.connect(admin).setMinAcceptedVersion(1),
    ).to.be.revertedWithCustomError(verifier, 'MinVersionDowngradeNotAllowed');

    // V1 is now rejected at floor check before even checking status
    await expect(
      verifier.connect(relayer).verifyAndConsume(msg1.message, msg1.data, env1),
    ).to.be.revertedWithCustomError(verifier, 'ProofVersionBelowMinimum');

    // Sunset V2 -> V2 is now rejected too
    await verifier.connect(admin).sunsetProofVersion(2);
    expect(await verifier.isVersionCurrentlyAccepted(2)).to.equal(false);
  });
});
