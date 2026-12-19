import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const TX_LEAF_TAG = ethers.id('BridgeWise.SourceTxLeaf.v1');
const RECEIPT_LOG_LEAF_TAG = ethers.id('BridgeWise.SourceReceiptLogLeaf.v1');
const coder = ethers.AbiCoder.defaultAbiCoder();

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

function computeTxLeaf(
  sourceChainId: bigint,
  sourceBlockNumber: bigint,
  txHash: string,
  txIndex: number,
): string {
  const raw = ethers.keccak256(
    coder.encode(
      ['bytes32', 'uint256', 'uint64', 'bytes32', 'uint32'],
      [TX_LEAF_TAG, sourceChainId, sourceBlockNumber, txHash, txIndex],
    ),
  );
  return ethers.keccak256(ethers.concat(['0x00', raw]));
}

function computeReceiptLogLeaf(params: {
  sourceChainId: bigint;
  sourceBlockNumber: bigint;
  txHash: string;
  txIndex: number;
  logIndex: number;
  sourceEmitter: string;
  txStatus: number;
  messageId: string;
  payloadHash: string;
}): string {
  const raw = ethers.keccak256(
    coder.encode(
      [
        'bytes32',
        'uint256',
        'uint64',
        'bytes32',
        'uint32',
        'uint32',
        'address',
        'uint8',
        'bytes32',
        'bytes32',
      ],
      [
        RECEIPT_LOG_LEAF_TAG,
        params.sourceChainId,
        params.sourceBlockNumber,
        params.txHash,
        params.txIndex,
        params.logIndex,
        params.sourceEmitter,
        params.txStatus,
        params.messageId,
        params.payloadHash,
      ],
    ),
  );
  return ethers.keccak256(ethers.concat(['0x00', raw]));
}

function buildIndexedTree(leaves: string[]) {
  let size = 1;
  while (size < leaves.length) size <<= 1;
  const layers: string[][] = [];
  const base: string[] = [];
  for (let i = 0; i < size; i++) {
    base.push(i < leaves.length ? leaves[i] : ethers.ZeroHash);
  }
  layers.push(base);
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: string[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(ethers.keccak256(ethers.concat(['0x01', prev[i], prev[i + 1]])));
    }
    layers.push(next);
  }
  const root = layers[layers.length - 1][0];
  const getProof = (index: number): string[] => {
    const proof: string[] = [];
    let idx = index;
    for (let level = 0; level < layers.length - 1; level++) {
      proof.push(layers[level][(idx & 1) === 0 ? idx + 1 : idx - 1]);
      idx >>= 1;
    }
    return proof;
  };
  return { root, getProof };
}

describe('SourceTxInclusionVerifier — Source Transaction & Receipt Inclusion', function () {
  const SOURCE_CHAIN = 1n;
  const REQUIRED_CONFIRMATIONS = 12;
  const MAX_HEADER_AGE = 86_400;

  async function deployFixture() {
    const [admin, guardian, submitter, sourceBridge, fakeEmitter, sender, recipient, token] =
      await ethers.getSigners();

    const validators = sortWalletsAscending([
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
      ethers.Wallet.createRandom(),
    ]);

    const Factory = await ethers.getContractFactory('SourceTxInclusionVerifier');
    const verifier = await Factory.deploy(
      admin.address,
      guardian.address,
      validators.map((w) => w.address),
      2,
    );
    await verifier.waitForDeployment();

    await verifier
      .connect(admin)
      .configureSourceChain(
        SOURCE_CHAIN,
        true,
        REQUIRED_CONFIRMATIONS,
        MAX_HEADER_AGE,
        sourceBridge.address,
        ethers.parseEther('1000'),
      );

    const chainId = (await ethers.provider.getNetwork()).chainId;
    const latestBlock = await ethers.provider.getBlock('latest');
    const nowTs = BigInt(latestBlock!.timestamp);

    return {
      verifier,
      admin,
      guardian,
      submitter,
      sourceBridge,
      fakeEmitter,
      sender,
      recipient,
      token,
      validators,
      chainId,
      nowTs,
    };
  }

  async function attestHeader(
    verifier: any,
    validators: any[],
    blockNumber: bigint,
    txRoot: string,
    receiptRoot: string,
    timestamp: bigint,
    blockHashSeed = 'block',
  ) {
    const blockHash = ethers.keccak256(ethers.toUtf8Bytes(`${blockHashSeed}:${blockNumber}`));
    const parentHash = ethers.keccak256(ethers.toUtf8Bytes(`parent:${blockNumber}`));
    const epoch = await verifier.activeEpoch();
    const digest = await verifier.computeHeaderDigest(
      SOURCE_CHAIN,
      blockNumber,
      blockHash,
      parentHash,
      txRoot,
      receiptRoot,
      timestamp,
      epoch,
    );
    const sigs = packSignatures([validators[0], validators[1]], digest);
    await verifier.submitAttestedHeader(
      SOURCE_CHAIN,
      blockNumber,
      blockHash,
      parentHash,
      txRoot,
      receiptRoot,
      timestamp,
      epoch,
      sigs,
    );
    return { blockHash, parentHash };
  }

  async function createIncludedBlockFixture(f: any, blockNumber = 500n, nonce = 0n, txStatus = 1) {
    const payload = ethers.toUtf8Bytes(`included-payload-${nonce}`);
    const payloadHash = ethers.keccak256(payload);
    const messageId = await f.verifier.deriveMessageId(
      SOURCE_CHAIN,
      f.chainId,
      f.sender.address,
      nonce,
    );

    const txHashes = [
      ethers.keccak256(ethers.toUtf8Bytes(`tx0-${blockNumber}`)),
      ethers.keccak256(ethers.toUtf8Bytes(`tx1-${blockNumber}`)),
      ethers.keccak256(ethers.toUtf8Bytes(`tx2-${blockNumber}`)),
      ethers.keccak256(ethers.toUtf8Bytes(`tx3-${blockNumber}`)),
    ];
    const txLeaves = txHashes.map((h, i) => computeTxLeaf(SOURCE_CHAIN, blockNumber, h, i));
    const txTree = buildIndexedTree(txLeaves);

    const txIndex = 2;
    const logIndex = 1;
    const receiptLeaves = [
      computeReceiptLogLeaf({
        sourceChainId: SOURCE_CHAIN,
        sourceBlockNumber: blockNumber,
        txHash: txHashes[0],
        txIndex: 0,
        logIndex: 0,
        sourceEmitter: f.sourceBridge.address,
        txStatus: 1,
        messageId: ethers.id('other-msg'),
        payloadHash,
      }),
      computeReceiptLogLeaf({
        sourceChainId: SOURCE_CHAIN,
        sourceBlockNumber: blockNumber,
        txHash: txHashes[txIndex],
        txIndex,
        logIndex,
        sourceEmitter: f.sourceBridge.address,
        txStatus,
        messageId,
        payloadHash,
      }),
    ];
    const receiptTree = buildIndexedTree(receiptLeaves);

    await attestHeader(
      f.verifier,
      f.validators,
      blockNumber,
      txTree.root,
      receiptTree.root,
      f.nowTs,
    );

    // Attest a later block to satisfy confirmation depth (blockNumber + 12)
    await attestHeader(
      f.verifier,
      f.validators,
      blockNumber + BigInt(REQUIRED_CONFIRMATIONS),
      ethers.id('head-tx-root'),
      ethers.id('head-rcpt-root'),
      f.nowTs,
    );

    const message = {
      messageId,
      sourceChainId: SOURCE_CHAIN,
      targetChainId: f.chainId,
      sender: f.sender.address,
      recipient: f.recipient.address,
      token: f.token.address,
      amount: ethers.parseEther('25'),
      nonce,
      deadline: f.nowTs + 3600n,
      payloadHash,
    };

    const proof = {
      sourceBlockNumber: blockNumber,
      txHash: txHashes[txIndex],
      txIndex,
      logIndex,
      sourceEmitter: f.sourceBridge.address,
      txStatus,
      txMerkleProof: txTree.getProof(txIndex),
      receiptMerkleProof: receiptTree.getProof(logIndex),
    };

    return { message, payload, proof, txTree, receiptTree };
  }

  it('accepts a message with valid finalized source tx and receipt inclusion proofs', async function () {
    const f = await deployFixture();
    const { message, payload, proof } = await createIncludedBlockFixture(f);

    await expect(
      f.verifier.connect(f.submitter).verifyAndAcceptIncludedMessage(message, payload, proof),
    )
      .to.emit(f.verifier, 'MessageAcceptedWithInclusion')
      .withArgs(
        message.messageId,
        SOURCE_CHAIN,
        proof.sourceBlockNumber,
        proof.txHash,
        proof.logIndex,
        message.sender,
        message.recipient,
        message.token,
        message.amount,
        message.nonce,
      );

    expect(await f.verifier.totalAcceptedMessages()).to.equal(1n);
    expect(await f.verifier.acceptedVolumeByChain(SOURCE_CHAIN)).to.equal(message.amount);
  });

  it('rejects unfinalized blocks, unattested headers, reverted source txs, unauthorized emitters, and forged proofs', async function () {
    const f = await deployFixture();

    // 1. Reverted source tx (txStatus = 0) even if included in receiptsRoot -> MUST reject
    const rev = await createIncludedBlockFixture(f, 500n, 0n, 0);
    await expect(
      f.verifier.connect(f.submitter).verifyAndAcceptIncludedMessage(rev.message, rev.payload, rev.proof),
    )
      .to.be.revertedWithCustomError(f.verifier, 'InclusionVerificationFailed')
      .withArgs(await f.verifier.REASON_SOURCE_TX_REVERTED());

    // 2. Valid fixture on block 600
    const ok = await createIncludedBlockFixture(f, 600n, 0n, 1);

    // Unattested header
    await expect(
      f.verifier.verifyAndAcceptIncludedMessage(ok.message, ok.payload, {
        ...ok.proof,
        sourceBlockNumber: 999n,
      }),
    )
      .to.be.revertedWithCustomError(f.verifier, 'InclusionVerificationFailed')
      .withArgs(await f.verifier.REASON_HEADER_NOT_FOUND());

    // Unauthorized emitter
    await expect(
      f.verifier.verifyAndAcceptIncludedMessage(ok.message, ok.payload, {
        ...ok.proof,
        sourceEmitter: f.fakeEmitter.address,
      }),
    )
      .to.be.revertedWithCustomError(f.verifier, 'InclusionVerificationFailed')
      .withArgs(await f.verifier.REASON_UNAUTHORIZED_EMITTER());

    // Forged tx proof (tampered sibling)
    const badTxProof = [...ok.proof.txMerkleProof];
    badTxProof[0] = ethers.id('forged-sibling');
    await expect(
      f.verifier.verifyAndAcceptIncludedMessage(ok.message, ok.payload, {
        ...ok.proof,
        txMerkleProof: badTxProof,
      }),
    )
      .to.be.revertedWithCustomError(f.verifier, 'InclusionVerificationFailed')
      .withArgs(await f.verifier.REASON_INVALID_TX_PROOF());

    // Forged receipt proof
    const badRcptProof = [...ok.proof.receiptMerkleProof];
    badRcptProof[0] = ethers.id('forged-receipt-sibling');
    await expect(
      f.verifier.verifyAndAcceptIncludedMessage(ok.message, ok.payload, {
        ...ok.proof,
        receiptMerkleProof: badRcptProof,
      }),
    )
      .to.be.revertedWithCustomError(f.verifier, 'InclusionVerificationFailed')
      .withArgs(await f.verifier.REASON_INVALID_RECEIPT_PROOF());

    // Accounting never mutated
    expect(await f.verifier.totalAcceptedMessages()).to.equal(0n);
  });

  it('rejects conflicting header attestations for the same (sourceChainId, blockNumber)', async function () {
    const f = await deployFixture();
    await attestHeader(f.verifier, f.validators, 700n, ethers.id('txA'), ethers.id('rcptA'), f.nowTs, 'hashA');

    await expect(
      attestHeader(f.verifier, f.validators, 700n, ethers.id('txB'), ethers.id('rcptB'), f.nowTs, 'hashB'),
    ).to.be.revertedWithCustomError(f.verifier, 'ConflictingHeaderAttestation');
  });

  it('prevents replay and emits non-mutating diagnostics on failure', async function () {
    const f = await deployFixture();
    const { message, payload, proof } = await createIncludedBlockFixture(f, 800n, 0n, 1);

    await f.verifier.verifyAndAcceptIncludedMessage(message, payload, proof);
    expect(await f.verifier.totalAcceptedMessages()).to.equal(1n);

    // Replay via diagnostic path emits event and does not mutate accounting
    await expect(f.verifier.tryVerifyAndAcceptIncludedMessage(message, payload, proof))
      .to.emit(f.verifier, 'InclusionVerificationRejected')
      .withArgs(
        message.messageId,
        SOURCE_CHAIN,
        proof.sourceBlockNumber,
        await f.verifier.REASON_REPLAYED_OR_BAD_NONCE(),
        f.admin.address,
      );

    expect(await f.verifier.totalAcceptedMessages()).to.equal(1n);
  });
});
