import { expect } from 'chai';
import { network } from 'hardhat';
import { ethers } from 'ethers';

const { ethers: hhEthers } = await network.connect();

enum ActionType {
  Mint = 0,
  Release = 1,
}

interface FinalityBoundTransfer {
  messageId: string;
  actionType: ActionType;
  sourceChainId: bigint;
  targetChainId: bigint;
  sourceBlockNumber: bigint;
  sourceBlockHash: string;
  sender: string;
  recipient: string;
  token: string;
  amount: bigint;
  nonce: bigint;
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

describe('SourceBlockFinalityGate (#1624)', function () {
  const SOURCE_CHAIN = 1n;

  async function deployFixture() {
    const [admin, guardian, attester, relayer, sender, recipient, token] =
      await hhEthers.getSigners();

    const validators = [
      new ethers.Wallet(
        '0x4444444444444444444444444444444444444444444444444444444444444444',
      ),
      new ethers.Wallet(
        '0x5555555555555555555555555555555555555555555555555555555555555555',
      ),
      new ethers.Wallet(
        '0x6666666666666666666666666666666666666666666666666666666666666666',
      ),
    ];

    const VaultFactory = await hhEthers.getContractFactory('MockMintReleaseVault');
    const vault = await VaultFactory.deploy();
    await vault.waitForDeployment();

    const GateFactory = await hhEthers.getContractFactory('SourceBlockFinalityGate');
    const gate = await GateFactory.deploy(
      admin.address,
      guardian.address,
      await vault.getAddress(),
      validators.map((v) => v.address),
      2,
    );
    await gate.waitForDeployment();

    await vault.setGate(await gate.getAddress());
    await gate.connect(admin).setFinalityAttester(attester.address, true);

    // Require 12 confirmations, max checkpoint age 600s, require exact sourceBlockHash match
    await gate
      .connect(admin)
      .setFinalityPolicy(SOURCE_CHAIN, true, 12, 600, true);

    const net = await hhEthers.provider.getNetwork();
    const targetChainId = net.chainId;

    return {
      gate,
      vault,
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

  async function buildSignedTransfer(
    gate: any,
    validators: ethers.Wallet[],
    params: {
      actionType: ActionType;
      sourceChainId: bigint;
      targetChainId: bigint;
      sourceBlockNumber: bigint;
      sourceBlockHash: string;
      sender: string;
      recipient: string;
      token: string;
      amount: bigint;
      nonce: bigint;
      data?: string;
    },
  ) {
    const latestBlock = await hhEthers.provider.getBlock('latest');
    const nowTs = BigInt(latestBlock!.timestamp);
    const data = params.data ?? ethers.hexlify(ethers.toUtf8Bytes(`transfer-${params.nonce}`));
    const payloadHash = ethers.keccak256(data);
    const messageId = await gate.deriveMessageId(
      params.sourceChainId,
      params.targetChainId,
      params.sender,
      params.nonce,
    );

    const transfer: FinalityBoundTransfer = {
      messageId,
      actionType: params.actionType,
      sourceChainId: params.sourceChainId,
      targetChainId: params.targetChainId,
      sourceBlockNumber: params.sourceBlockNumber,
      sourceBlockHash: params.sourceBlockHash,
      sender: params.sender,
      recipient: params.recipient,
      token: params.token,
      amount: params.amount,
      nonce: params.nonce,
      deadline: nowTs + 3600n,
      payloadHash,
    };

    const policy = await gate.getFinalityPolicy(params.sourceChainId);
    const digest = await gate.computeTransferDigest(transfer, policy.configVersion);
    const sigs = packSortedSignatures(digest, validators.slice(0, 2));
    return { transfer, data, sigs, digest };
  }

  it('blocks mint and release until source block reaches independent finality and block hash matches', async function () {
    const { gate, vault, attester, relayer, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    const block100Hash = ethers.keccak256(ethers.toUtf8Bytes('source-block-100'));
    const block112Hash = ethers.keccak256(ethers.toUtf8Bytes('source-block-112'));
    const wrongForkHash = ethers.keccak256(ethers.toUtf8Bytes('reorged-block-100'));

    const latestBlock = await hhEthers.provider.getBlock('latest');
    const nowTs = latestBlock!.timestamp;

    // 1. Before any checkpoint, mint MUST revert
    const mintTransfer = await buildSignedTransfer(gate, validators, {
      actionType: ActionType.Mint,
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 100n,
      sourceBlockHash: block100Hash,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 1000n,
      nonce: 0n,
    });

    await expect(
      gate.connect(relayer).executeMintOrRelease(mintTransfer.transfer, mintTransfer.data, mintTransfer.sigs),
    ).to.be.revertedWithCustomError(gate, 'SourceBlockNotFinalized');
    expect(await vault.mintCallCount()).to.equal(0n);

    // 2. Finalized block at 110 (only 10 confirmations < 12 required) -> still rejected
    await gate
      .connect(attester)
      .recordFinalizedCheckpoint(SOURCE_CHAIN, 110, ethers.keccak256(ethers.toUtf8Bytes('block-110')), nowTs);
    await expect(
      gate.connect(relayer).executeMintOrRelease(mintTransfer.transfer, mintTransfer.data, mintTransfer.sigs),
    ).to.be.revertedWithCustomError(gate, 'SourceBlockNotFinalized');

    // 3. Submit signed finality checkpoint at block 112 via permissionless relayer using validator quorum
    const cpDigest = await gate.computeCheckpointDigest(SOURCE_CHAIN, 112, block112Hash, nowTs);
    const cpSigs = packSortedSignatures(cpDigest, validators.slice(0, 2));
    await expect(
      gate.connect(relayer).submitSignedFinalityCheckpoint(SOURCE_CHAIN, 112, block112Hash, nowTs, cpSigs),
    ).to.emit(gate, 'FinalizedCheckpointRecorded');

    // 4. Block 100 has 12 confirmations, but its hash isn't attested yet -> rejected when requireBlockHashMatch = true
    await expect(
      gate.connect(relayer).executeMintOrRelease(mintTransfer.transfer, mintTransfer.data, mintTransfer.sigs),
    ).to.be.revertedWithCustomError(gate, 'SourceBlockHashUnattested');

    // 5. Attest canonical block 100 hash
    await gate
      .connect(attester)
      .recordHistoricalFinalizedBlockHash(SOURCE_CHAIN, 100, block100Hash);

    // 6. Equivocating hash for block 100 MUST be rejected
    await expect(
      gate.connect(attester).recordHistoricalFinalizedBlockHash(SOURCE_CHAIN, 100, wrongForkHash),
    ).to.be.revertedWithCustomError(gate, 'EquivocatingBlockHash');

    // 7. Transfer claiming reorged/wrong fork hash is rejected with zero accounting mutation
    const reorgTransfer = await buildSignedTransfer(gate, validators, {
      actionType: ActionType.Mint,
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 100n,
      sourceBlockHash: wrongForkHash,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 1000n,
      nonce: 0n,
    });
    await expect(
      gate.connect(relayer).executeMintOrRelease(reorgTransfer.transfer, reorgTransfer.data, reorgTransfer.sigs),
    ).to.be.revertedWithCustomError(gate, 'SourceBlockHashMismatch');
    expect(await gate.totalExecutedTransfers()).to.equal(0n);

    // 8. Valid finalized Mint succeeds!
    await expect(
      gate.connect(relayer).executeMintOrRelease(mintTransfer.transfer, mintTransfer.data, mintTransfer.sigs),
    ).to.emit(gate, 'FinalizedTransferExecuted');
    expect(await vault.mintedBalances(token.address, recipient.address)).to.equal(1000n);
    expect(await gate.totalMintedByToken(token.address)).to.equal(1000n);

    // 9. Valid finalized Release succeeds for nonce 1!
    const releaseTransfer = await buildSignedTransfer(gate, validators, {
      actionType: ActionType.Release,
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 100n,
      sourceBlockHash: block100Hash,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 750n,
      nonce: 1n,
    });
    await gate
      .connect(relayer)
      .executeMintOrRelease(releaseTransfer.transfer, releaseTransfer.data, releaseTransfer.sigs);
    expect(await vault.releasedBalances(token.address, recipient.address)).to.equal(750n);
    expect(await gate.totalReleasedByToken(token.address)).to.equal(750n);
    expect(await gate.totalExecutedTransfers()).to.equal(2n);
  });

  it('rejects stale finality checkpoints and rolls back accounting if target reverts', async function () {
    const { gate, vault, attester, relayer, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    const block200Hash = ethers.keccak256(ethers.toUtf8Bytes('block-200'));
    const latestBlock = await hhEthers.provider.getBlock('latest');
    const nowTs = latestBlock!.timestamp;

    await gate
      .connect(attester)
      .recordFinalizedCheckpoint(SOURCE_CHAIN, 220, ethers.keccak256(ethers.toUtf8Bytes('block-220')), nowTs);
    await gate.connect(attester).recordHistoricalFinalizedBlockHash(SOURCE_CHAIN, 200, block200Hash);

    // Target revert rolls back all gate state (consumedMessages, nonce, accounting)
    await vault.setShouldRevert(true);
    const tx0 = await buildSignedTransfer(gate, validators, {
      actionType: ActionType.Mint,
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 200n,
      sourceBlockHash: block200Hash,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 500n,
      nonce: 0n,
    });
    await expect(
      gate.connect(relayer).executeMintOrRelease(tx0.transfer, tx0.data, tx0.sigs),
    ).to.be.revertedWithCustomError(vault, 'ForcedTargetFailure');

    expect(await gate.consumedMessages(tx0.transfer.messageId)).to.equal(false);
    expect(await gate.expectedNonce(SOURCE_CHAIN, sender.address)).to.equal(0n);
    expect(await gate.totalMintedByToken(token.address)).to.equal(0n);

    // Re-enable target, then advance time past maxFinalityAgeSecs (600s) -> stale checkpoint rejected!
    await vault.setShouldRevert(false);
    await advanceTime(601);
    await expect(
      gate.connect(relayer).executeMintOrRelease(tx0.transfer, tx0.data, tx0.sigs),
    ).to.be.revertedWithCustomError(gate, 'StaleFinalityCheckpoint');
  });

  it('rejects unauthorized attesters and unchanged accounting mutation', async function () {
    const { gate, vault, relayer } =
      await deployFixture();

    await expect(
      gate.connect(relayer).recordFinalizedCheckpoint(
        SOURCE_CHAIN,
        120,
        ethers.keccak256(ethers.toUtf8Bytes('unauthorized-block')),
        (await hhEthers.provider.getBlock('latest'))!.timestamp,
      ),
    ).to.be.revertedWithCustomError(gate, 'UnauthorizedAttester');

    expect(await gate.totalExecutedTransfers()).to.equal(0n);
    expect(await vault.mintCallCount()).to.equal(0n);
  });

  it('rejects replayed transfers and removed validators after rotation', async function () {
    const { gate, admin, attester, relayer, sender, recipient, token, validators, targetChainId } =
      await deployFixture();

    const block300Hash = ethers.keccak256(ethers.toUtf8Bytes('block-300'));
    const latestBlock = await hhEthers.provider.getBlock('latest');
    const nowTs = latestBlock!.timestamp;

    await gate
      .connect(attester)
      .recordFinalizedCheckpoint(SOURCE_CHAIN, 320, ethers.keccak256(ethers.toUtf8Bytes('block-320')), nowTs);
    await gate.connect(attester).recordHistoricalFinalizedBlockHash(SOURCE_CHAIN, 300, block300Hash);

    const tx0 = await buildSignedTransfer(gate, validators, {
      actionType: ActionType.Release,
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 300n,
      sourceBlockHash: block300Hash,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 250n,
      nonce: 0n,
    });

    await gate.connect(relayer).executeMintOrRelease(tx0.transfer, tx0.data, tx0.sigs);

    // Replay rejected
    await expect(
      gate.connect(relayer).executeMintOrRelease(tx0.transfer, tx0.data, tx0.sigs),
    ).to.be.revertedWithCustomError(gate, 'MessageAlreadyConsumed');

    // Remove validators[0] -> quorum signed by [validators[0], validators[1]] now only has 1 active signer < 2
    await gate.connect(admin).setValidator(validators[0].address, false);
    const tx1 = await buildSignedTransfer(gate, validators, {
      actionType: ActionType.Release,
      sourceChainId: SOURCE_CHAIN,
      targetChainId,
      sourceBlockNumber: 300n,
      sourceBlockHash: block300Hash,
      sender: sender.address,
      recipient: recipient.address,
      token: token.address,
      amount: 250n,
      nonce: 1n,
    });
    await expect(
      gate.connect(relayer).executeMintOrRelease(tx1.transfer, tx1.data, tx1.sigs),
    ).to.be.revertedWithCustomError(gate, 'QuorumNotMet');
  });
});
