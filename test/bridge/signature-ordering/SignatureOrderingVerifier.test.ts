import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const SOURCE_CHAIN_ID = 1n;
const SOURCE_BLOCK_NUMBER = 100n;
const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function byAddress(a: any, b: any): number {
  const av = BigInt(a.address);
  const bv = BigInt(b.address);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

async function signOrdered(digest: string, wallets: any[]): Promise<string> {
  const sorted = [...wallets].sort(byAddress);
  let packed = '0x';
  for (const w of sorted) {
    const sig = w.signingKey.sign(digest);
    packed +=
      sig.r.slice(2) +
      sig.s.slice(2) +
      sig.v.toString(16).padStart(2, '0');
  }
  return packed;
}

async function packRaw(sigs: Array<{ r: string; s: string; v: number }>): Promise<string> {
  let packed = '0x';
  for (const sig of sigs) {
    packed +=
      sig.r.slice(2) +
      sig.s.slice(2) +
      sig.v.toString(16).padStart(2, '0');
  }
  return packed;
}

describe('SignatureOrderingVerifier — Unit, Adversarial & Finality Tests', function () {
  async function deployFixture() {
    const [admin, guardian, executor, sender, recipient, attacker] =
      await ethers.getSigners();
    const val1 = ethers.Wallet.createRandom();
    const val2 = ethers.Wallet.createRandom();
    const val3 = ethers.Wallet.createRandom();
    const val4 = ethers.Wallet.createRandom();

    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(
      admin.address,
      guardian.address,
      [val1.address, val2.address, val3.address],
      2,
    );
    await verifier.waitForDeployment();

    await verifier.connect(admin).setExecutor(executor.address, true);
    await verifier.connect(admin).setSourceChainEnabled(SOURCE_CHAIN_ID, true);
    await verifier.connect(admin).setFinalizedSourceBlock(SOURCE_CHAIN_ID, 200n);

    const Token = await ethers.getContractFactory('MockOrderedToken');
    const token = await Token.deploy();
    await token.waitForDeployment();

    const Executor = await ethers.getContractFactory('MockOrderedExecutor');
    const mockExecutor = await Executor.deploy(await verifier.getAddress());
    await mockExecutor.waitForDeployment();
    await verifier.connect(admin).setExecutor(await mockExecutor.getAddress(), true);
    await token.mint(await mockExecutor.getAddress(), ethers.parseEther('1000000'));

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const latestBlock = await ethers.provider.getBlock('latest');
    const now = BigInt(latestBlock!.timestamp);

    async function makeMessage(overrides: Record<string, any> = {}) {
      const senderAddr = overrides.sender ?? sender.address;
      const nonce = overrides.nonce ?? 0n;
      const computedId = await verifier.computeMessageId(
        overrides.sourceChainId ?? SOURCE_CHAIN_ID,
        overrides.targetChainId ?? chainId,
        senderAddr,
        nonce,
      );
      return {
        messageId: overrides.messageId ?? computedId,
        sourceChainId: overrides.sourceChainId ?? SOURCE_CHAIN_ID,
        targetChainId: overrides.targetChainId ?? chainId,
        sourceBlockNumber: overrides.sourceBlockNumber ?? SOURCE_BLOCK_NUMBER,
        sender: senderAddr,
        recipient: overrides.recipient ?? recipient.address,
        token: overrides.token ?? (await token.getAddress()),
        amount: overrides.amount ?? ethers.parseEther('10'),
        nonce,
        deadline: overrides.deadline ?? now + 3600n,
        payloadHash: overrides.payloadHash ?? ethers.keccak256(ethers.toUtf8Bytes('payload')),
      };
    }

    async function signMessage(msg: any, wallets: any[]) {
      const digest = await verifier.computeDigest(msg);
      return signOrdered(digest, wallets);
    }

    return {
      verifier,
      token,
      mockExecutor,
      admin,
      guardian,
      executor,
      sender,
      recipient,
      attacker,
      val1,
      val2,
      val3,
      val4,
      chainId,
      now,
      makeMessage,
      signMessage,
    };
  }

  it('accepts a valid canonically ordered quorum and records accounting', async function () {
    const { verifier, executor, val1, val2, makeMessage, signMessage } = await deployFixture();
    const m = await makeMessage();
    const sigs = await signMessage(m, [val1, val2]);

    await expect(verifier.connect(executor).verifyAndConsume(m, sigs))
      .to.emit(verifier, 'OrderedMessageVerified')
      .withArgs(m.messageId, SOURCE_CHAIN_ID, m.sender, SOURCE_BLOCK_NUMBER, 0n, 2);

    expect(await verifier.consumedMessages(m.messageId)).to.equal(true);
    expect(await verifier.expectedNonce(SOURCE_CHAIN_ID, m.sender)).to.equal(1n);
    expect(await verifier.totalVerifiedMessages()).to.equal(1n);
    expect(await verifier.verifiedVolumeByChain(SOURCE_CHAIN_ID)).to.equal(m.amount);
  });

  it('accepts signatures in ascending order regardless of the off-chain wallet list order', async function () {
    const { verifier, executor, val1, val2, val3, makeMessage, signMessage } = await deployFixture();
    const m = await makeMessage();
    const sigs = await signMessage(m, [val3, val1, val2]);
    await verifier.connect(executor).verifyAndConsume(m, sigs);
    expect(await verifier.totalVerifiedMessages()).to.equal(1n);
  });

  it('rejects unsorted signatures with NonAscendingSigners', async function () {
    const { verifier, executor, val1, val2, makeMessage } = await deployFixture();
    const m = await makeMessage();
    const digest = await verifier.computeDigest(m);
    const sorted = [val1, val2].sort(byAddress);
    const sigA = sorted[0].signingKey.sign(digest);
    const sigB = sorted[1].signingKey.sign(digest);
    // Swap the two valid signatures so the addresses are strictly descending.
    const unsorted = await packRaw([
      { r: sigB.r, s: sigB.s, v: sigB.v },
      { r: sigA.r, s: sigA.s, v: sigA.v },
    ]);
    await expect(verifier.connect(executor).verifyAndConsume(m, unsorted))
      .to.be.revertedWithCustomError(verifier, 'NonAscendingSigners');
  });

  it('rejects adjacent duplicate signers with DuplicateSigner', async function () {
    const { verifier, executor, val1, val2, makeMessage } = await deployFixture();
    const m = await makeMessage();
    const digest = await verifier.computeDigest(m);
    const sig = val1.signingKey.sign(digest);
    const packed = await packRaw([
      { r: sig.r, s: sig.s, v: sig.v },
      { r: sig.r, s: sig.s, v: sig.v },
    ]);
    await expect(verifier.connect(executor).verifyAndConsume(m, packed))
      .to.be.revertedWithCustomError(verifier, 'DuplicateSigner')
      .withArgs(1, val1.address);
  });

  it('rejects non-adjacent duplicate signers explicitly', async function () {
    const { verifier, executor, val1, val2, val3, makeMessage } = await deployFixture();
    const m = await makeMessage();
    const digest = await verifier.computeDigest(m);
    const [a, b] = [val1, val2, val3].sort(byAddress);
    const sigA = a.signingKey.sign(digest);
    const sigB = b.signingKey.sign(digest);
    const packed = await packRaw([
      { r: sigA.r, s: sigA.s, v: sigA.v },
      { r: sigB.r, s: sigB.s, v: sigB.v },
      { r: sigA.r, s: sigA.s, v: sigA.v },
    ]);
    await expect(verifier.connect(executor).verifyAndConsume(m, packed))
      .to.be.revertedWithCustomError(verifier, 'DuplicateSigner')
      .withArgs(2, a.address);
  });

  it('rejects EIP-2 high-s malleable signatures', async function () {
    const { verifier, executor, val1, val2, makeMessage } = await deployFixture();
    const m = await makeMessage();
    const digest = await verifier.computeDigest(m);
    const sorted = [val1, val2].sort(byAddress);
    const s0 = sorted[0].signingKey.sign(digest);
    const highS = '0x' + (SECP256K1_N - BigInt(s0.s)).toString(16).padStart(64, '0');
    const packed = await packRaw([
      { r: s0.r, s: highS, v: s0.v === 27 ? 28 : 27 },
      (() => {
        const s1 = sorted[1].signingKey.sign(digest);
        return { r: s1.r, s: s1.s, v: s1.v };
      })(),
    ]);
    await expect(verifier.connect(executor).verifyAndConsume(m, packed))
      .to.be.revertedWithCustomError(verifier, 'MalleableSignatureS');
  });

  it('rejects invalid v, zero recovery, malformed length, and too many signatures', async function () {
    const { verifier, executor, val1, val2, makeMessage } = await deployFixture();
    const m = await makeMessage();
    const digest = await verifier.computeDigest(m);
    const sorted = [val1, val2].sort(byAddress);
    const s0 = sorted[0].signingKey.sign(digest);
    const s1 = sorted[1].signingKey.sign(digest);

    const badV = await packRaw([
      { r: s0.r, s: s0.s, v: 29 },
      { r: s1.r, s: s1.s, v: s1.v },
    ]);
    await expect(verifier.connect(executor).verifyAndConsume(m, badV))
      .to.be.revertedWithCustomError(verifier, 'InvalidSignatureV');

    const zeroRecovery = await packRaw([
      { r: ethers.ZeroHash, s: ethers.ZeroHash, v: 27 },
      { r: s1.r, s: s1.s, v: s1.v },
    ]);
    await expect(verifier.connect(executor).verifyAndConsume(m, zeroRecovery))
      .to.be.revertedWithCustomError(verifier, 'InvalidRecoveredSigner');

    await expect(verifier.connect(executor).verifyAndConsume(m, '0x'))
      .to.be.revertedWithCustomError(verifier, 'InvalidSignatureLength');
    await expect(verifier.connect(executor).verifyAndConsume(m, '0x' + '00'.repeat(64)))
      .to.be.revertedWithCustomError(verifier, 'InvalidSignatureLength');

    const tooMany = '0x' + '00'.repeat(65 * 33);
    await expect(verifier.connect(executor).verifyAndConsume(m, tooMany))
      .to.be.revertedWithCustomError(verifier, 'TooManySignatures');
  });

  it('rejects insufficient quorum and unauthorized (non-validator) signers', async function () {
    const { verifier, executor, val1, attacker, makeMessage, signMessage } = await deployFixture();
    const m = await makeMessage();

    const one = await signMessage(m, [val1]);
    await expect(verifier.connect(executor).verifyAndConsume(m, one))
      .to.be.revertedWithCustomError(verifier, 'InsufficientQuorum');

    const rogue = ethers.Wallet.createRandom();
    const attackerMsg = await makeMessage({ nonce: 0n, sender: rogue.address });
    const attackerSigs = await signMessage(attackerMsg, [val1, rogue]);
    await expect(verifier.connect(executor).verifyAndConsume(attackerMsg, attackerSigs))
      .to.be.revertedWithCustomError(verifier, 'UnauthorizedSigner')
      .withArgs(1, rogue.address);
  });

  it('enforces validator rotation: removed validators cannot sign, added validators can', async function () {
    const { verifier, admin, executor, val1, val2, val3, val4, makeMessage, signMessage } =
      await deployFixture();

    await verifier.connect(admin).setValidator(val3.address, false);
    const m1 = await makeMessage({ nonce: 0n });
    const withRemoved = await signMessage(m1, [val1, val3]);
    await expect(verifier.connect(executor).verifyAndConsume(m1, withRemoved))
      .to.be.revertedWithCustomError(verifier, 'UnauthorizedSigner');

    await verifier.connect(admin).setValidator(val4.address, true);
    const m2 = await makeMessage({ nonce: 0n });
    const withAdded = await signMessage(m2, [val1, val4]);
    await verifier.connect(executor).verifyAndConsume(m2, withAdded);
    expect(await verifier.totalVerifiedMessages()).to.equal(1n);

    // Cannot remove below threshold
    await verifier.connect(admin).setQuorumThreshold(3);
    await expect(verifier.connect(admin).setValidator(val1.address, false))
      .to.be.revertedWithCustomError(verifier, 'InvalidQuorumThreshold');
  });

  it('enforces explicit quorum threshold changes', async function () {
    const { verifier, admin, executor, val1, val2, val3, makeMessage, signMessage } =
      await deployFixture();
    await verifier.connect(admin).setQuorumThreshold(3);
    const m = await makeMessage();
    const two = await signMessage(m, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(m, two))
      .to.be.revertedWithCustomError(verifier, 'InsufficientQuorum')
      .withArgs(2, 3);
    const three = await signMessage(m, [val1, val2, val3]);
    await verifier.connect(executor).verifyAndConsume(m, three);
    expect(await verifier.totalVerifiedMessages()).to.equal(1n);
  });

  it('enforces explicit source-chain finality checkpoints', async function () {
    const { verifier, admin, executor, val1, val2, makeMessage, signMessage } =
      await deployFixture();

    // 201 > finalized 200
    const unfinalized = await makeMessage({ sourceBlockNumber: 201n, nonce: 0n });
    const sigs1 = await signMessage(unfinalized, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(unfinalized, sigs1))
      .to.be.revertedWithCustomError(verifier, 'SourceBlockNotFinalized')
      .withArgs(201n, 200n, SOURCE_CHAIN_ID);

    // Zero block number
    const zeroBlock = await makeMessage({ sourceBlockNumber: 0n, nonce: 0n });
    const sigsZero = await signMessage(zeroBlock, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(zeroBlock, sigsZero))
      .to.be.revertedWithCustomError(verifier, 'InvalidSourceBlock');

    // Non-monotonic checkpoint rejected
    await expect(verifier.connect(admin).setFinalizedSourceBlock(SOURCE_CHAIN_ID, 200n))
      .to.be.revertedWithCustomError(verifier, 'NonMonotonicFinalizedBlock');
    await expect(verifier.connect(admin).setFinalizedSourceBlock(SOURCE_CHAIN_ID, 199n))
      .to.be.revertedWithCustomError(verifier, 'NonMonotonicFinalizedBlock');

    // Exactly at finalized boundary succeeds
    const atBoundary = await makeMessage({ sourceBlockNumber: 200n, nonce: 0n });
    const sigs2 = await signMessage(atBoundary, [val1, val2]);
    await verifier.connect(executor).verifyAndConsume(atBoundary, sigs2);
    expect(await verifier.totalVerifiedMessages()).to.equal(1n);
  });

  it('rejects tampered messageId, wrong target chain, disabled source chain, stale deadline', async function () {
    const { verifier, executor, val1, val2, makeMessage, signMessage, chainId } =
      await deployFixture();

    const badId = await makeMessage({ messageId: ethers.ZeroHash });
    const sigsBadId = await signMessage(badId, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(badId, sigsBadId))
      .to.be.revertedWithCustomError(verifier, 'MessageIdMismatch');

    const wrongTarget = await makeMessage({ targetChainId: chainId + 1n });
    const sigsWrongTarget = await signMessage(wrongTarget, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(wrongTarget, sigsWrongTarget))
      .to.be.revertedWithCustomError(verifier, 'TargetChainMismatch');

    const disabledSource = await makeMessage({ sourceChainId: 10n });
    const sigsDisabled = await signMessage(disabledSource, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(disabledSource, sigsDisabled))
      .to.be.revertedWithCustomError(verifier, 'SourceChainDisabled');

    const stale = await makeMessage({ deadline: 1n });
    const sigsStale = await signMessage(stale, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(stale, sigsStale))
      .to.be.revertedWithCustomError(verifier, 'MessageExpired');
  });

  it('rejects replayed, delayed (post-nonce) and reordered submissions', async function () {
    const { verifier, executor, val1, val2, makeMessage, signMessage } = await deployFixture();

    const m0 = await makeMessage({ nonce: 0n });
    const sigs0 = await signMessage(m0, [val1, val2]);
    await verifier.connect(executor).verifyAndConsume(m0, sigs0);

    // Exact replay
    await expect(verifier.connect(executor).verifyAndConsume(m0, sigs0))
      .to.be.revertedWithCustomError(verifier, 'MessageAlreadyConsumed');

    // Out-of-order nonce (1 before 2)
    const m2 = await makeMessage({ nonce: 2n });
    const sigs2 = await signMessage(m2, [val1, val2]);
    await expect(verifier.connect(executor).verifyAndConsume(m2, sigs2))
      .to.be.revertedWithCustomError(verifier, 'InvalidNonce')
      .withArgs(1n, 2n);

    // Delayed valid message with next nonce still works
    const m1 = await makeMessage({ nonce: 1n, deadline: m0.deadline + 60n });
    const sigs1 = await signMessage(m1, [val1, val2]);
    await verifier.connect(executor).verifyAndConsume(m1, sigs1);
    expect(await verifier.totalVerifiedMessages()).to.equal(2n);
  });

  it('gates execution, enforces pause, and rejects unauthorized governance calls', async function () {
    const { verifier, admin, guardian, executor, attacker, val1, val2, makeMessage, signMessage } =
      await deployFixture();
    const m = await makeMessage();
    const sigs = await signMessage(m, [val1, val2]);

    await expect(verifier.connect(attacker).verifyAndConsume(m, sigs))
      .to.be.revertedWithCustomError(verifier, 'Unauthorized');

    await verifier.connect(guardian).pause();
    await expect(verifier.connect(executor).verifyAndConsume(m, sigs))
      .to.be.revertedWithCustomError(verifier, 'ContractPaused');
    await expect(verifier.connect(guardian).unpause())
      .to.be.revertedWithCustomError(verifier, 'Unauthorized');
    await verifier.connect(admin).unpause();
    await verifier.connect(executor).verifyAndConsume(m, sigs);

    await expect(verifier.connect(attacker).setValidator(val1.address, false))
      .to.be.revertedWithCustomError(verifier, 'Unauthorized');
    await expect(verifier.connect(attacker).setSourceChainEnabled(10n, true))
      .to.be.revertedWithCustomError(verifier, 'Unauthorized');
  });

  it('does not mutate accounting or release funds when verification fails', async function () {
    const { verifier, token, mockExecutor, val1, val2, makeMessage, signMessage } =
      await deployFixture();
    const m = await makeMessage();
    const digest = await verifier.computeDigest(m);
    const sorted = [val1, val2].sort(byAddress);
    const sigA = sorted[0].signingKey.sign(digest);
    const sigB = sorted[1].signingKey.sign(digest);
    const badSigs = await packRaw([
      { r: sigB.r, s: sigB.s, v: sigB.v },
      { r: sigA.r, s: sigA.s, v: sigA.v },
    ]);

    const beforeBalance = await token.balanceOf(m.recipient);
    await expect(
      mockExecutor.execute(m, badSigs, await token.getAddress()),
    ).to.be.revertedWithCustomError(verifier, 'NonAscendingSigners');

    expect(await verifier.totalVerifiedMessages()).to.equal(0n);
    expect(await verifier.verifiedVolumeByChain(SOURCE_CHAIN_ID)).to.equal(0n);
    expect(await verifier.consumedMessages(m.messageId)).to.equal(false);
    expect(await verifier.expectedNonce(SOURCE_CHAIN_ID, m.sender)).to.equal(0n);
    expect(await mockExecutor.totalReleased()).to.equal(0n);
    expect(await token.balanceOf(m.recipient)).to.equal(beforeBalance);

    // A subsequently valid submission still works, proving no partial mutation.
    const goodSigs = await signMessage(m, [val1, val2]);
    await mockExecutor.execute(m, goodSigs, await token.getAddress());
    expect(await verifier.totalVerifiedMessages()).to.equal(1n);
    expect(await token.balanceOf(m.recipient)).to.equal(m.amount);
  });

  it('exposes deterministic ordering helper and view verification', async function () {
    const { verifier, val1, val2, makeMessage, signMessage } = await deployFixture();
    const sorted = [val1, val2].sort(byAddress);
    expect(await verifier.isStrictlyAscending([sorted[0].address, sorted[1].address])).to.equal(true);
    expect(await verifier.isStrictlyAscending([sorted[1].address, sorted[0].address])).to.equal(false);
    expect(await verifier.isStrictlyAscending([sorted[0].address, sorted[0].address])).to.equal(false);

    const m = await makeMessage();
    const sigs = await signMessage(m, [val1, val2]);
    const recovered = await verifier.verifyOrderedSignatures(await verifier.computeDigest(m), sigs);
    expect(recovered).to.deep.equal([sorted[0].address, sorted[1].address]);
  });
});
