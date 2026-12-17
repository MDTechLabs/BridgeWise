import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state;
  };
}

function byAddress(a: any, b: any): number {
  const av = BigInt(a.address);
  const bv = BigInt(b.address);
  return av < bv ? -1 : av > bv ? 1 : 0;
}

function shuffle<T>(items: T[], rand: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = rand() % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function pack(digest: string, wallets: any[]): Promise<string> {
  let packed = '0x';
  for (const w of wallets) {
    const sig = w.signingKey.sign(digest);
    packed += sig.r.slice(2) + sig.s.slice(2) + sig.v.toString(16).padStart(2, '0');
  }
  return packed;
}

describe('SignatureOrderingVerifier — Fuzz & Invariant Tests', function () {
  it('accepts exactly the ascending ordering of a valid signer subset and rejects every other permutation', async function () {
    const [admin, guardian, executor] = await ethers.getSigners();
    const wallets = Array.from({ length: 5 }, () => ethers.Wallet.createRandom()).sort(byAddress);
    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(
      admin.address,
      guardian.address,
      wallets.map((w) => w.address),
      2,
    );
    await verifier.waitForDeployment();
    await verifier.connect(admin).setExecutor(executor.address, true);
    await verifier.connect(admin).setSourceChainEnabled(1n, true);
    await verifier.connect(admin).setFinalizedSourceBlock(1n, 500n);

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const block = await ethers.provider.getBlock('latest');
    const deadline = BigInt(block!.timestamp) + 3600n;
    const rand = createPrng(0x51a7c0de);

    for (let i = 0; i < 12; i++) {
      const subsetSize = 2 + (rand() % 3); // 2..4 signers
      const subset = shuffle(wallets, rand).slice(0, subsetSize).sort(byAddress);
      const nonce = 0n; // each iteration uses a fresh sender, so first nonce is 0
      const sender = ethers.Wallet.createRandom().address;
      const messageId = await verifier.computeMessageId(1n, chainId, sender, nonce);
      const msg = {
        messageId,
        sourceChainId: 1n,
        targetChainId: chainId,
        sourceBlockNumber: 100n + BigInt(rand() % 50),
        sender,
        recipient: ethers.Wallet.createRandom().address,
        token: ethers.Wallet.createRandom().address,
        amount: BigInt(1 + (rand() % 1000)),
        nonce,
        deadline,
        payloadHash: ethers.keccak256(ethers.toUtf8Bytes(`payload-${i}`)),
      };
      const digest = await verifier.computeDigest(msg);

      // Every non-ascending permutation must fail without mutating state.
      const permutations = [shuffle(subset, rand), [...subset].reverse()];
      for (const perm of permutations) {
        const isAscending = perm.every(
          (w, idx) => idx === 0 || BigInt(w.address) > BigInt(perm[idx - 1].address),
        );
        if (isAscending) continue;
        const before = await verifier.totalVerifiedMessages();
        await expect(
          verifier.connect(executor).verifyAndConsume(msg, await pack(digest, perm)),
        ).to.be.revertedWithCustomError(verifier, 'NonAscendingSigners');
        expect(await verifier.totalVerifiedMessages()).to.equal(before);
      }

      // Duplicate signer (even in otherwise ascending prefix) must fail.
      const dup = [subset[0], subset[0]];
      await expect(
        verifier.connect(executor).verifyAndConsume(msg, await pack(digest, dup)),
      ).to.be.revertedWithCustomError(verifier, 'DuplicateSigner');

      // Canonical order succeeds exactly once.
      await verifier.connect(executor).verifyAndConsume(msg, await pack(digest, subset));
      expect(await verifier.consumedMessages(messageId)).to.equal(true);
      await expect(
        verifier.connect(executor).verifyAndConsume(msg, await pack(digest, subset)),
      ).to.be.revertedWithCustomError(verifier, 'MessageAlreadyConsumed');
    }

    expect(await verifier.totalVerifiedMessages()).to.equal(12n);
  });

  it('maintains nonce monotonicity and accounting invariants across randomized failures', async function () {
    const [admin, guardian, executor] = await ethers.getSigners();
    const validators = Array.from({ length: 3 }, () => ethers.Wallet.createRandom()).sort(byAddress);
    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(
      admin.address,
      guardian.address,
      validators.map((v) => v.address),
      2,
    );
    await verifier.waitForDeployment();
    await verifier.connect(admin).setExecutor(executor.address, true);
    const chains = [1n, 10n, 42161n];
    for (const c of chains) {
      await verifier.connect(admin).setSourceChainEnabled(c, true);
      await verifier.connect(admin).setFinalizedSourceBlock(c, 1000n);
    }
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const block = await ethers.provider.getBlock('latest');
    const deadline = BigInt(block!.timestamp) + 86400n;
    const rand = createPrng(0xbadc0de);

    const senders = Array.from({ length: 3 }, () => ethers.Wallet.createRandom().address);
    const nextNonce = new Map<string, bigint>();
    let expectedMessages = 0n;
    let expectedVolume = 0n;
    const expectedByChain = new Map<bigint, bigint>();

    for (let step = 0; step < 40; step++) {
      const src = chains[rand() % chains.length];
      const sender = senders[rand() % senders.length];
      const key = `${src}:${sender}`;
      const nonce = nextNonce.get(key) ?? 0n;
      const messageId = await verifier.computeMessageId(src, chainId, sender, nonce);
      const msg = {
        messageId,
        sourceChainId: src,
        targetChainId: chainId,
        sourceBlockNumber: 10n + BigInt(rand() % 990),
        sender,
        recipient: ethers.Wallet.createRandom().address,
        token: ethers.Wallet.createRandom().address,
        amount: 1n + BigInt(rand() % 500),
        nonce,
        deadline,
        payloadHash: ethers.keccak256(ethers.toUtf8Bytes(`fuzz-${step}`)),
      };
      const digest = await verifier.computeDigest(msg);
      const sorted = validators.slice(0, 2).sort(byAddress);

      const roll = rand() % 5;
      if (roll === 0) {
        // out-of-order nonce failure must not mutate state
        const badNonceMsg = { ...msg, nonce: nonce + 1n };
        const badNonceId = await verifier.computeMessageId(src, chainId, sender, nonce + 1n);
        badNonceMsg.messageId = badNonceId;
        const badDigest = await verifier.computeDigest(badNonceMsg);
        await expect(
          verifier.connect(executor).verifyAndConsume(badNonceMsg, await pack(badDigest, sorted)),
        ).to.be.revertedWithCustomError(verifier, 'InvalidNonce');
      } else if (roll === 1) {
        // unfinalized source block failure
        const unfinalized = { ...msg, sourceBlockNumber: 1001n };
        const unfDigest = await verifier.computeDigest(unfinalized);
        await expect(
          verifier.connect(executor).verifyAndConsume(unfinalized, await pack(unfDigest, sorted)),
        ).to.be.revertedWithCustomError(verifier, 'SourceBlockNotFinalized');
      } else if (roll === 2) {
        // unsorted signatures
        const unsorted = [...sorted].reverse();
        await expect(
          verifier.connect(executor).verifyAndConsume(msg, await pack(digest, unsorted)),
        ).to.be.revertedWithCustomError(verifier, 'NonAscendingSigners');
      } else {
        await verifier.connect(executor).verifyAndConsume(msg, await pack(digest, sorted));
        nextNonce.set(key, nonce + 1n);
        expectedMessages += 1n;
        expectedVolume += msg.amount;
        expectedByChain.set(src, (expectedByChain.get(src) ?? 0n) + msg.amount);
      }

      // Invariants re-asserted every step: no accounting mutation on failure.
      expect(await verifier.totalVerifiedMessages()).to.equal(expectedMessages);
      expect(await verifier.expectedNonce(src, sender)).to.equal(nextNonce.get(key) ?? 0n);
    }

    expect(await verifier.totalVerifiedMessages()).to.equal(expectedMessages);
    for (const c of chains) {
      expect(await verifier.verifiedVolumeByChain(c)).to.equal(expectedByChain.get(c) ?? 0n);
    }
  });
});
