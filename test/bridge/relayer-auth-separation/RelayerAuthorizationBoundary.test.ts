import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

function sortWalletsAscending(wallets: any[]) {
  return [...wallets].sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));
}

function packSignatures(wallets: any[], digest: string): string {
  const sorted = sortWalletsAscending(wallets);
  let packed = '0x';
  for (const w of sorted) {
    const sig = w.signingKey.sign(digest);
    packed += sig.r.slice(2) + sig.s.slice(2) + sig.v.toString(16).padStart(2, '0');
  }
  return packed;
}

describe('RelayerAuthorizationBoundary — Transport vs Message Authorization Separation', function () {
  const SOURCE_CHAIN = 1n;
  const OVERLAP_WINDOW = 3600n;

  async function deployFixture() {
    const [admin, guardian, attester, relayerA, relayerB, randomRelayer, sender, recipient, token] =
      await ethers.getSigners();

    const validatorsEpoch1 = sortWalletsAscending([
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
    ]);
    const validatorsEpoch2 = sortWalletsAscending([
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
    ]);

    const Factory = await ethers.getContractFactory('RelayerAuthorizationBoundary');
    const boundary = await Factory.deploy(
      admin.address,
      guardian.address,
      validatorsEpoch1.map((w) => w.address),
      2,
      OVERLAP_WINDOW,
    );
    await boundary.waitForDeployment();

    await boundary.connect(admin).setFinalityAttester(attester.address, true);
    await boundary.connect(admin).setChainPolicy(SOURCE_CHAIN, true, 12, ethers.parseEther('1000'));
    await boundary.connect(attester).updateFinalizedSourceBlock(SOURCE_CHAIN, 200n);

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const latestBlock = await ethers.provider.getBlock('latest');
    const nowTs = BigInt(latestBlock!.timestamp);

    return {
      boundary,
      admin,
      guardian,
      attester,
      relayerA,
      relayerB,
      randomRelayer,
      sender,
      recipient,
      token,
      validatorsEpoch1,
      validatorsEpoch2,
      chainId,
      nowTs,
    };
  }

  async function buildMessage(
    boundary: any,
    chainId: bigint,
    sender: string,
    recipient: string,
    token: string,
    nonce: bigint,
    nowTs: bigint,
    overrides: Record<string, any> = {},
  ) {
    const payload = overrides.payload ?? ethers.toUtf8Bytes('bridge-transfer-payload');
    const payloadHash = overrides.payloadHash ?? ethers.keccak256(payload);
    const sourceChainId = overrides.sourceChainId ?? SOURCE_CHAIN;
    const targetChainId = overrides.targetChainId ?? chainId;
    const messageId =
      overrides.messageId ??
      (await boundary.deriveMessageId(sourceChainId, targetChainId, sender, nonce));

    const msg = {
      messageId,
      sourceChainId,
      targetChainId,
      sourceBlockNumber: overrides.sourceBlockNumber ?? 150n,
      sender,
      recipient,
      token,
      amount: overrides.amount ?? ethers.parseEther('10'),
      nonce,
      deadline: overrides.deadline ?? nowTs + 3600n,
      payloadHash,
    };
    return { msg, payload };
  }

  it('allows ANY arbitrary transport relayer to deliver a validly authorized message (transport-independent digest)', async function () {
    const f = await deployFixture();
    const { msg, payload } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
    );

    const digestFromA = await f.boundary.connect(f.relayerA).computeDigest(msg);
    const digestFromRandom = await f.boundary.connect(f.randomRelayer).computeDigest(msg);
    expect(digestFromA).to.equal(digestFromRandom);

    const sigs = packSignatures([f.validatorsEpoch1[0], f.validatorsEpoch1[1]], digestFromA);

    // Unregistered random relayer submits and succeeds
    await expect(
      f.boundary.connect(f.randomRelayer).verifyAndConsumeMessage(msg, payload, 1n, sigs),
    )
      .to.emit(f.boundary, 'MessageAuthorized')
      .withArgs(
        msg.messageId,
        SOURCE_CHAIN,
        f.sender.address,
        f.recipient.address,
        f.token.address,
        msg.amount,
        0n,
        1n,
        f.randomRelayer.address,
      );

    expect(await f.boundary.totalAuthorizedMessages()).to.equal(1n);
    expect(await f.boundary.authorizedVolumeByChain(SOURCE_CHAIN)).to.equal(msg.amount);
  });

  it('NEVER lets a privileged/registered transport relayer bypass cryptographic quorum or finality checks', async function () {
    const f = await deployFixture();
    await f.boundary
      .connect(f.admin)
      .configureTransportRelayer(f.relayerA.address, true, false, 0, f.relayerA.address);

    const { msg, payload } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
    );
    const digest = await f.boundary.computeDigest(msg);

    // Only 1 signature (below quorum=2) submitted by registered relayerA -> MUST fail
    const insufficientSigs = packSignatures([f.validatorsEpoch1[0]], digest);
    await expect(
      f.boundary.connect(f.relayerA).verifyAndConsumeMessage(msg, payload, 1n, insufficientSigs),
    )
      .to.be.revertedWithCustomError(f.boundary, 'VerificationFailed')
      .withArgs(await f.boundary.REASON_QUORUM_NOT_MET());

    // Insufficient finality (block 195 vs finalized 200, needs 12) -> MUST fail even with valid quorum
    const { msg: unfinalizedMsg, payload: p2 } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
      { sourceBlockNumber: 195n },
    );
    const d2 = await f.boundary.computeDigest(unfinalizedMsg);
    const validSigs = packSignatures([f.validatorsEpoch1[0], f.validatorsEpoch1[1]], d2);
    await expect(
      f.boundary.connect(f.relayerA).verifyAndConsumeMessage(unfinalizedMsg, p2, 1n, validSigs),
    )
      .to.be.revertedWithCustomError(f.boundary, 'VerificationFailed')
      .withArgs(await f.boundary.REASON_INSUFFICIENT_FINALITY());

    expect(await f.boundary.totalAuthorizedMessages()).to.equal(0n);
  });

  it('enforces validator rotation overlap window and prohibits cross-epoch signature mixing', async function () {
    const f = await deployFixture();
    await f.boundary
      .connect(f.admin)
      .rotateValidatorSet(
        f.validatorsEpoch2.map((w) => w.address),
        2,
      );

    // Outgoing epoch 1 still works inside overlap window
    const { msg: m0, payload: p0 } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
    );
    const d0 = await f.boundary.computeDigest(m0);
    const mixedSigs = packSignatures([f.validatorsEpoch1[0], f.validatorsEpoch2[0]], d0);

    // Mixing epoch1 + epoch2 signers MUST fail quorum for both epoch 1 and epoch 2
    await expect(
      f.boundary.connect(f.relayerA).verifyAndConsumeMessage(m0, p0, 1n, mixedSigs),
    )
      .to.be.revertedWithCustomError(f.boundary, 'VerificationFailed')
      .withArgs(await f.boundary.REASON_QUORUM_NOT_MET());

    await expect(
      f.boundary.connect(f.relayerA).verifyAndConsumeMessage(m0, p0, 2n, mixedSigs),
    )
      .to.be.revertedWithCustomError(f.boundary, 'VerificationFailed')
      .withArgs(await f.boundary.REASON_QUORUM_NOT_MET());

    // Pure epoch 1 quorum succeeds during overlap
    const epoch1Sigs = packSignatures([f.validatorsEpoch1[0], f.validatorsEpoch1[1]], d0);
    await f.boundary.connect(f.relayerA).verifyAndConsumeMessage(m0, p0, 1n, epoch1Sigs);

    // After overlap window expires, epoch 1 is rejected
    await ethers.provider.send('evm_increaseTime', [Number(OVERLAP_WINDOW) + 10]);
    await ethers.provider.send('evm_mine', []);

    const { msg: m1, payload: p1 } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      1n,
      f.nowTs + OVERLAP_WINDOW + 1000n,
    );
    const d1 = await f.boundary.computeDigest(m1);
    const staleEpoch1Sigs = packSignatures([f.validatorsEpoch1[0], f.validatorsEpoch1[1]], d1);
    await expect(
      f.boundary.connect(f.relayerA).verifyAndConsumeMessage(m1, p1, 1n, staleEpoch1Sigs),
    )
      .to.be.revertedWithCustomError(f.boundary, 'VerificationFailed')
      .withArgs(await f.boundary.REASON_STALE_OR_INVALID_EPOCH());

    // Active epoch 2 succeeds
    const epoch2Sigs = packSignatures([f.validatorsEpoch2[0], f.validatorsEpoch2[1]], d1);
    await f.boundary.connect(f.relayerB).verifyAndConsumeMessage(m1, p1, 2n, epoch2Sigs);
    expect(await f.boundary.totalAuthorizedMessages()).to.equal(2n);
  });

  it('revokes an equivocating validator permissionlessly and rejects its signatures immediately', async function () {
    const f = await deployFixture();
    const { msg: msgA } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
      { amount: ethers.parseEther('10') },
    );
    const { msg: msgB } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
      { amount: ethers.parseEther('999') },
    );

    const dA = await f.boundary.computeDigest(msgA);
    const dB = await f.boundary.computeDigest(msgB);
    const badVal = f.validatorsEpoch1[0];
    const sigA = packSignatures([badVal], dA);
    const sigB = packSignatures([badVal], dB);

    await expect(
      f.boundary.connect(f.randomRelayer).reportEquivocation(1n, msgA, msgB, sigA, sigB),
    )
      .to.emit(f.boundary, 'ValidatorEquivocationProven')
      .withArgs(badVal.address, 1n, msgA.messageId, dA, dB, f.randomRelayer.address);

    // Bundle with [badVal, val1] now has only 1 valid validator -> fails quorum
    const { msg: mValid, payload: pValid } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
    );
    const dValid = await f.boundary.computeDigest(mValid);
    const taintedBundle = packSignatures([badVal, f.validatorsEpoch1[1]], dValid);
    await expect(
      f.boundary.connect(f.relayerA).verifyAndConsumeMessage(mValid, pValid, 1n, taintedBundle),
    )
      .to.be.revertedWithCustomError(f.boundary, 'VerificationFailed')
      .withArgs(await f.boundary.REASON_QUORUM_NOT_MET());
  });

  it('handles delayed, reordered, and repeated submissions without mutating accounting on failure and emits actionable diagnostics', async function () {
    const f = await deployFixture();
    const { msg: m0, payload: p0 } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      0n,
      f.nowTs,
    );
    const { msg: m1, payload: p1 } = await buildMessage(
      f.boundary,
      f.chainId,
      f.sender.address,
      f.recipient.address,
      f.token.address,
      1n,
      f.nowTs,
    );

    const sigs0 = packSignatures(
      [f.validatorsEpoch1[0], f.validatorsEpoch1[1]],
      await f.boundary.computeDigest(m0),
    );
    const sigs1 = packSignatures(
      [f.validatorsEpoch1[0], f.validatorsEpoch1[1]],
      await f.boundary.computeDigest(m1),
    );

    // Reordered: submit nonce 1 before nonce 0 via non-reverting diagnostic path
    await expect(f.boundary.connect(f.relayerA).tryVerifyAndConsumeMessage(m1, p1, 1n, sigs1))
      .to.emit(f.boundary, 'VerificationRejected')
      .withArgs(
        m1.messageId,
        SOURCE_CHAIN,
        await f.boundary.REASON_REPLAYED_OR_BAD_NONCE(),
        f.relayerA.address,
      );
    expect(await f.boundary.totalAuthorizedMessages()).to.equal(0n);

    // Valid order: nonce 0 then nonce 1
    await f.boundary.connect(f.relayerA).verifyAndConsumeMessage(m0, p0, 1n, sigs0);
    await f.boundary.connect(f.relayerB).verifyAndConsumeMessage(m1, p1, 1n, sigs1);
    expect(await f.boundary.totalAuthorizedMessages()).to.equal(2n);

    // Repeated/replayed submission emits diagnostic and does not mutate accounting
    await expect(f.boundary.connect(f.relayerB).tryVerifyAndConsumeMessage(m0, p0, 1n, sigs0))
      .to.emit(f.boundary, 'VerificationRejected')
      .withArgs(
        m0.messageId,
        SOURCE_CHAIN,
        await f.boundary.REASON_REPLAYED_OR_BAD_NONCE(),
        f.relayerB.address,
      );
    expect(await f.boundary.totalAuthorizedMessages()).to.equal(2n);
  });
});
