import { expect } from 'chai';
import { network } from 'hardhat';
import { ethers } from 'ethers';

const { ethers: hhEthers } = await network.connect();

const SECP256K1_N = BigInt(
  '0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141',
);

interface BridgeMessage {
  messageId: string;
  sourceChainId: bigint;
  targetChainId: bigint;
  sender: string;
  recipient: string;
  token: string;
  amount: bigint;
  nonce: bigint;
  sourceBlockNumber: bigint;
  deadline: bigint;
  payloadHash: string;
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

describe('RelayerSubmissionRateLimiter (#1621)', function () {
  const SOURCE_CHAIN_A = 10n;
  const SOURCE_CHAIN_B = 42161n;

  async function deployFixture() {
    const [admin, guardian, attester, relayerA, relayerB, sender, recipient, token] =
      await hhEthers.getSigners();

    // Deterministic private keys for reproducible cross-language vectors
    const validators = [
      new ethers.Wallet(
        '0x1111111111111111111111111111111111111111111111111111111111111111',
      ),
      new ethers.Wallet(
        '0x2222222222222222222222222222222222222222222222222222222222222222',
      ),
      new ethers.Wallet(
        '0x3333333333333333333333333333333333333333333333333333333333333333',
      ),
    ];

    const Factory = await hhEthers.getContractFactory('RelayerSubmissionRateLimiter');
    const limiter = await Factory.deploy(
      admin.address,
      guardian.address,
      validators.map((v) => v.address),
      2,
    );
    await limiter.waitForDeployment();

    await limiter.connect(admin).setCheckpointAttester(attester.address, true);

    // Chain A: window 300s, max 3/chain, max 2/relayer, cooldown 10s, max volume 2500
    await limiter.connect(admin).setSourceChainRatePolicy(
      SOURCE_CHAIN_A,
      true,
      6,
      300,
      3,
      2,
      10,
      2500n,
    );
    await limiter.connect(attester).updateFinalizedSourceBlock(SOURCE_CHAIN_A, 1000);

    // Chain B: independent rate policy (window 300s, max 2/chain, max 2/relayer, no cooldown, max volume 10000)
    await limiter.connect(admin).setSourceChainRatePolicy(
      SOURCE_CHAIN_B,
      true,
      3,
      300,
      2,
      2,
      0,
      10000n,
    );
    await limiter.connect(attester).updateFinalizedSourceBlock(SOURCE_CHAIN_B, 500);

    const net = await hhEthers.provider.getNetwork();
    const targetChainId = net.chainId;

    return {
      limiter,
      admin,
      guardian,
      attester,
      relayerA,
      relayerB,
      sender,
      recipient,
      token,
      validators,
      targetChainId,
    };
  }

  async function buildSignedSubmission(
    limiter: any,
    validators: ethers.Wallet[],
    params: {
      sourceChainId: bigint;
      targetChainId: bigint;
      sender: string;
      recipient: string;
      token: string;
      amount: bigint;
      nonce: bigint;
      sourceBlockNumber: bigint;
      data?: string;
      configVersion?: number;
      deadlineOffset?: bigint;
    },
  ) {
    const latestBlock = await hhEthers.provider.getBlock('latest');
    const nowTs = BigInt(latestBlock!.timestamp);
    const data = params.data ?? ethers.hexlify(ethers.toUtf8Bytes(`msg-${params.nonce}`));
    const payloadHash = ethers.keccak256(data);
    const messageId = await limiter.deriveMessageId(
      params.sourceChainId,
      params.targetChainId,
      params.sender,
      params.nonce,
    );

    const message: BridgeMessage = {
      messageId,
      sourceChainId: params.sourceChainId,
      targetChainId: params.targetChainId,
      sender: params.sender,
      recipient: params.recipient,
      token: params.token,
      amount: params.amount,
      nonce: params.nonce,
      sourceBlockNumber: params.sourceBlockNumber,
      deadline: nowTs + (params.deadlineOffset ?? 3600n),
      payloadHash,
    };

    const policy = await limiter.getSourceChainRatePolicy(params.sourceChainId);
    const configVersion = params.configVersion ?? Number(policy.configVersion);
    const digest = await limiter.computeDigest(message, configVersion);
    const sigs = packSortedSignatures(digest, validators.slice(0, 2));

    return { message, data, sigs, digest, configVersion };
  }

  it('accepts valid submissions independent of relayer identity and enforces per-relayer & per-chain caps', async function () {
    const { limiter, relayerA, relayerB, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    // Align to the start of a 300s window so all submissions in this test occur in the same window
    const blk = await hhEthers.provider.getBlock('latest');
    const rem = blk!.timestamp % 300;
    if (rem > 150) {
      await advanceTime(300 - rem + 2);
    }

    // Submission 0 by relayerA
    const sub0 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 500n,
      nonce: 0n,
      sourceBlockNumber: 990n,
    });
    await expect(limiter.connect(relayerA).submitMessage(sub0.message, sub0.data, sub0.sigs))
      .to.emit(limiter, 'RateLimitedSubmissionAccepted');

    // Cooldown enforced for relayerA within 10s
    const sub1 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 500n,
      nonce: 1n,
      sourceBlockNumber: 990n,
    });
    await expect(
      limiter.connect(relayerA).submitMessage(sub1.message, sub1.data, sub1.sigs),
    ).to.be.revertedWithCustomError(limiter, 'RelayerCooldownActive');

    // Advance past 10s cooldown -> relayerA submits #2 (hits per-relayer limit of 2)
    await advanceTime(11);
    await limiter.connect(relayerA).submitMessage(sub1.message, sub1.data, sub1.sigs);

    // relayerA is now capped at 2 submissions in this window
    const sub2 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 500n,
      nonce: 2n,
      sourceBlockNumber: 990n,
    });
    await advanceTime(11);
    await expect(
      limiter.connect(relayerA).submitMessage(sub2.message, sub2.data, sub2.sigs),
    ).to.be.revertedWithCustomError(limiter, 'RelayerRateLimitExceeded');

    // Same cryptographically signed message CAN be submitted by relayerB (independent of relayer identity!)
    await limiter.connect(relayerB).submitMessage(sub2.message, sub2.data, sub2.sigs);

    // Chain A now has 3/3 submissions in this window -> even relayerB is blocked by chain cap
    const sub3 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 3n,
      sourceBlockNumber: 990n,
    });
    await advanceTime(11);
    await expect(
      limiter.connect(relayerB).submitMessage(sub3.message, sub3.data, sub3.sigs),
    ).to.be.revertedWithCustomError(limiter, 'ChainRateLimitExceeded');

    // Accounting was NOT mutated by the rejected submissions
    expect(await limiter.totalVerifiedMessages()).to.equal(3n);
    expect(await limiter.verifiedVolumeByChain(SOURCE_CHAIN_A)).to.equal(1500n);
    expect(await limiter.expectedNonce(SOURCE_CHAIN_A, sender.address)).to.equal(3n);

    // Chain B is completely unaffected by Chain A hitting its rate limit!
    const subB0 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_B,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 1000n,
      nonce: 0n,
      sourceBlockNumber: 490n,
    });
    await limiter.connect(relayerA).submitMessage(subB0.message, subB0.data, subB0.sigs);
    expect(await limiter.verifiedVolumeByChain(SOURCE_CHAIN_B)).to.equal(1000n);

    // Advancing to the next 300s window resets Chain A quota cleanly
    await advanceTime(301);
    await limiter.connect(relayerB).submitMessage(sub3.message, sub3.data, sub3.sigs);
    expect(await limiter.totalVerifiedMessages()).to.equal(5n);
  });

  it('enforces per-window volume cap per source chain without mutating accounting on failure', async function () {
    const { limiter, relayerA, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    const sub0 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 2000n,
      nonce: 0n,
      sourceBlockNumber: 990n,
    });
    await limiter.connect(relayerA).submitMessage(sub0.message, sub0.data, sub0.sigs);

    await advanceTime(11);
    // 2000 + 600 = 2600 > 2500 cap
    const sub1 = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 600n,
      nonce: 1n,
      sourceBlockNumber: 990n,
    });
    await expect(
      limiter.connect(relayerA).submitMessage(sub1.message, sub1.data, sub1.sigs),
    ).to.be.revertedWithCustomError(limiter, 'ChainVolumeLimitExceeded');

    expect(await limiter.totalVerifiedMessages()).to.equal(1n);
    expect(await limiter.verifiedVolumeByChain(SOURCE_CHAIN_A)).to.equal(2000n);
  });

  it('rejects replayed, reordered, stale, unfinalized, wrong-domain, and malleable signatures', async function () {
    const { limiter, relayerA, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    // 1. Reordered nonce (nonce 1 before nonce 0)
    const reordered = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 1n,
      sourceBlockNumber: 990n,
    });
    await expect(
      limiter.connect(relayerA).submitMessage(reordered.message, reordered.data, reordered.sigs),
    ).to.be.revertedWithCustomError(limiter, 'InvalidNonce');

    // 2. Unfinalized source block (finalized is 1000, required confirmations is 6 -> block 996 fails)
    const unfinalized = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 0n,
      sourceBlockNumber: 996n,
    });
    await expect(
      limiter.connect(relayerA).submitMessage(unfinalized.message, unfinalized.data, unfinalized.sigs),
    ).to.be.revertedWithCustomError(limiter, 'SourceBlockNotFinalized');

    // 3. Stale/expired deadline
    const expired = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 0n,
      sourceBlockNumber: 990n,
      deadlineOffset: 5n,
    });
    await advanceTime(10);
    await expect(
      limiter.connect(relayerA).submitMessage(expired.message, expired.data, expired.sigs),
    ).to.be.revertedWithCustomError(limiter, 'MessageExpired');

    // 4. Wrong target chain domain
    const wrongDomain = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId: targetChainId + 99n,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 0n,
      sourceBlockNumber: 990n,
    });
    await expect(
      limiter.connect(relayerA).submitMessage(wrongDomain.message, wrongDomain.data, wrongDomain.sigs),
    ).to.be.revertedWithCustomError(limiter, 'TargetChainMismatch');

    // 5. High-s malleable signature
    const valid = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 0n,
      sourceBlockNumber: 990n,
    });
    const sig0 = validators[0].signingKey.sign(valid.digest);
    const highS = ethers.toBeHex(SECP256K1_N - BigInt(sig0.s), 32);
    const flippedV = sig0.v === 27 ? 28 : 27;
    const malleableSigs = ethers.concat([
      sig0.r,
      highS,
      ethers.toBeHex(flippedV, 1),
    ]);
    await expect(
      limiter.connect(relayerA).submitMessage(valid.message, valid.data, malleableSigs),
    ).to.be.revertedWithCustomError(limiter, 'MalleableSignatureS');

    // 6. Valid submission succeeds, then replay fails
    await limiter.connect(relayerA).submitMessage(valid.message, valid.data, valid.sigs);
    await advanceTime(11);
    await expect(
      limiter.connect(relayerA).submitMessage(valid.message, valid.data, valid.sigs),
    ).to.be.revertedWithCustomError(limiter, 'MessageAlreadyConsumed');

    expect(await limiter.totalVerifiedMessages()).to.equal(1n);
  });

  it('invalidates pre-update attestations when chain rate policy version increments', async function () {
    const { limiter, admin, relayerA, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    const oldSub = await buildSignedSubmission(limiter, validators, {
      sourceChainId: SOURCE_CHAIN_A,
      targetChainId,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 100n,
      nonce: 0n,
      sourceBlockNumber: 990n,
    });

    // Admin tightens policy -> increments configVersion from 1 to 2
    await limiter.connect(admin).setSourceChainRatePolicy(
      SOURCE_CHAIN_A,
      true,
      6,
      300,
      1,
      1,
      10,
      1000n,
    );

    // Pre-update signature no longer matches new configVersion digest
    await expect(
      limiter.connect(relayerA).submitMessage(oldSub.message, oldSub.data, oldSub.sigs),
    ).to.revert(hhEthers);
    expect(await limiter.totalVerifiedMessages()).to.equal(0n);
  });
});
