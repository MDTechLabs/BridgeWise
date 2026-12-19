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

describe('RelayerAuthorizationBoundary — Property / Fuzz Tests', function () {
  const SOURCE_CHAIN = 1n;

  it('maintains transport-independence and strict nonce/accounting invariants across 25 randomized relayer submissions', async function () {
    const [admin, guardian, attester, sender, recipient, token, ...relayers] =
      await ethers.getSigners();

    const validators = sortWalletsAscending([
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
    ]);

    const Factory = await ethers.getContractFactory('RelayerAuthorizationBoundary');
    const boundary = await Factory.deploy(
      admin.address,
      guardian.address,
      validators.map((w) => w.address),
      2,
      3600,
    );
    await boundary.waitForDeployment();

    await boundary.connect(admin).setFinalityAttester(attester.address, true);
    await boundary.connect(admin).setChainPolicy(SOURCE_CHAIN, true, 12, ethers.parseEther('10000'));
    await boundary.connect(attester).updateFinalizedSourceBlock(SOURCE_CHAIN, 1000n);

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const nowTs = BigInt((await ethers.provider.getBlock('latest'))!.timestamp);

    let expectedTotal = 0n;
    let expectedVolume = 0n;

    for (let i = 0; i < 25; i++) {
      const nonce = BigInt(i);
      const amount = BigInt(i + 1) * 10n ** 15n;
      const payload = ethers.toUtf8Bytes(`fuzz-payload-${i}`);
      const payloadHash = ethers.keccak256(payload);
      const messageId = await boundary.deriveMessageId(SOURCE_CHAIN, chainId, sender.address, nonce);

      const msg = {
        messageId,
        sourceChainId: SOURCE_CHAIN,
        targetChainId: chainId,
        sourceBlockNumber: 900n + BigInt(i),
        sender: sender.address,
        recipient: recipient.address,
        token: token.address,
        amount,
        nonce,
        deadline: nowTs + 7200n,
        payloadHash,
      };

      const relayer = relayers[i % relayers.length];
      const digest = await boundary.connect(relayer).computeDigest(msg);
      const sigs = packSignatures([validators[i % 2], validators[2]], digest);

      // Every 5th step, try submitting with wrong nonce via diagnostic path -> must not mutate accounting
      if (i % 5 === 0) {
        const badMsg = { ...msg, nonce: nonce + 1n };
        const badId = await boundary.deriveMessageId(
          SOURCE_CHAIN,
          chainId,
          sender.address,
          nonce + 1n,
        );
        badMsg.messageId = badId;
        const badSigs = packSignatures(
          [validators[0], validators[1]],
          await boundary.computeDigest(badMsg),
        );
        await boundary.connect(relayer).tryVerifyAndConsumeMessage(badMsg, payload, 1n, badSigs);
        expect(await boundary.totalAuthorizedMessages()).to.equal(expectedTotal);
        expect(await boundary.authorizedVolumeByChain(SOURCE_CHAIN)).to.equal(expectedVolume);
      }

      await boundary.connect(relayer).verifyAndConsumeMessage(msg, payload, 1n, sigs);
      expectedTotal += 1n;
      expectedVolume += amount;

      expect(await boundary.totalAuthorizedMessages()).to.equal(expectedTotal);
      expect(await boundary.authorizedVolumeByChain(SOURCE_CHAIN)).to.equal(expectedVolume);
      expect(await boundary.expectedNonce(SOURCE_CHAIN, sender.address)).to.equal(nonce + 1n);
    }
  });
});
