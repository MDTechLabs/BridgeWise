import { expect } from 'chai';
import { network } from 'hardhat';
import { ethers } from 'ethers';

const { ethers: hhEthers } = await network.connect();

function hashLeaf(payload: Uint8Array | string): string {
  return ethers.keccak256(ethers.concat(['0x00', ethers.getBytes(payload)]));
}

function hashNode(left: string, right: string): string {
  return ethers.keccak256(ethers.concat(['0x01', left, right]));
}

/**
 * Builds a complete binary Merkle tree of power-of-2 leaves using domain-separated
 * RFC 6962 hashing (`0x00 || leaf`, `0x01 || left || right`).
 */
function buildDomainSeparatedTree(leafPayloads: string[]) {
  const n = leafPayloads.length;
  if (n < 2 || (n & (n - 1)) !== 0) {
    throw new Error('leafPayloads length must be a power of 2 >= 2');
  }
  const depth = Math.log2(n);
  const levels: string[][] = [];
  levels.push(leafPayloads.map((p) => hashLeaf(p)));

  while (levels[levels.length - 1].length > 1) {
    const prev = levels[levels.length - 1];
    const next: string[] = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(hashNode(prev[i], prev[i + 1]));
    }
    levels.push(next);
  }

  const root = levels[levels.length - 1][0];

  function getSiblings(index: number): string[] {
    const siblings: string[] = [];
    let idx = index;
    for (let lvl = 0; lvl < depth; lvl++) {
      const siblingIdx = (idx & 1) === 0 ? idx + 1 : idx - 1;
      siblings.push(levels[lvl][siblingIdx]);
      idx >>= 1;
    }
    return siblings;
  }

  function encodeProof(index: number): string {
    const siblings = getSiblings(index);
    return ethers.concat([ethers.toBeHex(depth, 2), ...siblings]);
  }

  return { root, depth, levels, getSiblings, encodeProof };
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

describe('StrictMerkleProofVerifier (#1626)', function () {
  const SOURCE_CHAIN = 10n;

  async function deployFixture() {
    const [admin, guardian, attester, relayer] = await hhEthers.getSigners();
    const validators = [
      new ethers.Wallet(
        '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
      new ethers.Wallet(
        '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      ),
      new ethers.Wallet(
        '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
      ),
    ];

    const Factory = await hhEthers.getContractFactory('StrictMerkleProofVerifier');
    const verifier = await Factory.deploy(
      admin.address,
      guardian.address,
      validators.map((v) => v.address),
      2,
    );
    await verifier.waitForDeployment();

    await verifier.connect(admin).setCheckpointAttester(attester.address, true);
    await verifier.connect(admin).configureSourceChain(SOURCE_CHAIN, true, 5);
    await verifier.connect(attester).updateFinalizedSourceBlock(SOURCE_CHAIN, 1000);

    return { verifier, admin, guardian, attester, relayer, validators };
  }

  it('verifies all leaves in valid depth-2 and depth-3 domain-separated Merkle trees', async function () {
    const { verifier } = await deployFixture();

    const payloads = Array.from({ length: 8 }, (_, i) =>
      ethers.hexlify(ethers.toUtf8Bytes(`bridge-leaf-${i}`)),
    );
    const tree = buildDomainSeparatedTree(payloads);

    for (let i = 0; i < payloads.length; i++) {
      const encoded = tree.encodeProof(i);
      const leafHash = await verifier.verifyEncodedProof(
        encoded,
        tree.depth,
        tree.root,
        payloads[i],
        i,
      );
      expect(leafHash).to.equal(hashLeaf(payloads[i]));
    }
  });

  it('rejects malformed proof depths (too short, > MAX_PROOF_DEPTH, declared mismatch, expected mismatch, out-of-range index)', async function () {
    const { verifier } = await deployFixture();

    const payloads = ['0x01', '0x02', '0x03', '0x04'];
    const tree = buildDomainSeparatedTree(payloads);
    const siblings0 = tree.getSiblings(0);

    // 1. Encoded proof shorter than 2-byte header
    await expect(
      verifier.verifyEncodedProof('0x00', 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'EncodedProofTooShort');

    // 2. Declared depth > MAX_PROOF_DEPTH (65)
    const tooDeepNodes = Array.from({ length: 65 }, () => ethers.keccak256('0x01'));
    const tooDeepEncoded = ethers.concat([ethers.toBeHex(65, 2), ...tooDeepNodes]);
    await expect(
      verifier.verifyEncodedProof(tooDeepEncoded, 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'ProofDepthExceedsMax');

    // 3. Declared depth says 3, but only 2 sibling nodes provided (truncated)
    const truncatedEncoded = ethers.concat([ethers.toBeHex(3, 2), ...siblings0]);
    await expect(
      verifier.verifyEncodedProof(truncatedEncoded, 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'DeclaredDepthLengthMismatch');

    // 4. Declared depth says 1, but 2 sibling nodes provided (extra node)
    const extraNodeEncoded = ethers.concat([ethers.toBeHex(1, 2), ...siblings0]);
    await expect(
      verifier.verifyEncodedProof(extraNodeEncoded, 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'DeclaredDepthLengthMismatch');

    // 5. Well-formed depth-2 proof evaluated against expectedDepth = 3 -> ProofDepthMismatch
    const validEncoded = tree.encodeProof(0);
    await expect(
      verifier.verifyEncodedProof(validEncoded, 3, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'ProofDepthMismatch');

    // 6. Out-of-range leafIndex (index 4 for depth 2, where max leaves = 4 -> valid indices 0..3)
    await expect(
      verifier.verifyEncodedProof(validEncoded, 2, tree.root, payloads[0], 4),
    ).to.be.revertedWithCustomError(verifier, 'LeafIndexOutOfRange');
  });

  it('accepts the maximum proof depth boundary only for canonical encodings', async function () {
    const { verifier } = await deployFixture();
    const payload = '0x1234';
    const maxDepth = 64;
    const sibling = ethers.keccak256(ethers.toUtf8Bytes('sibling'));
    const encoded = ethers.concat([
      ethers.toBeHex(maxDepth, 2),
      ...Array.from({ length: maxDepth }, () => sibling),
    ]);

    await expect(
      verifier.verifyEncodedProof(
        encoded,
        maxDepth,
        ethers.keccak256(ethers.toUtf8Bytes('root')),
        payload,
        0,
      ),
    ).to.be.revertedWithCustomError(verifier, 'InvalidMerkleProof');
  });

  it('rejects malformed node encodings (non-32-byte length, trailing bytes, zero sibling, zero root, empty leaf, second-preimage)', async function () {
    const { verifier } = await deployFixture();

    const payloads = ['0xaa11', '0xbb22', '0xcc33', '0xdd44'];
    const tree = buildDomainSeparatedTree(payloads);
    const siblings0 = tree.getSiblings(0);

    // 1. Trailing garbage byte after valid encoded proof -> MalformedNodeEncodingLength
    const trailingGarbage = ethers.concat([tree.encodeProof(0), '0xff']);
    await expect(
      verifier.verifyEncodedProof(trailingGarbage, 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'MalformedNodeEncodingLength');

    // 2. Truncated 31-byte sibling node -> MalformedNodeEncodingLength
    const truncatedNode = ethers.concat([
      ethers.toBeHex(2, 2),
      siblings0[0],
      ethers.getBytes(siblings0[1]).slice(0, 31),
    ]);
    await expect(
      verifier.verifyEncodedProof(truncatedNode, 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'MalformedNodeEncodingLength');

    // 3. Zero-hash sibling node -> ZeroSiblingNode
    const zeroSiblingProof = ethers.concat([
      ethers.toBeHex(2, 2),
      siblings0[0],
      ethers.ZeroHash,
    ]);
    await expect(
      verifier.verifyEncodedProof(zeroSiblingProof, 2, tree.root, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'ZeroSiblingNode');

    // 4. Zero root -> ZeroMerkleRoot
    await expect(
      verifier.verifyEncodedProof(tree.encodeProof(0), 2, ethers.ZeroHash, payloads[0], 0),
    ).to.be.revertedWithCustomError(verifier, 'ZeroMerkleRoot');

    // 5. Empty leaf payload -> EmptyLeafPayload
    await expect(
      verifier.verifyEncodedProof(tree.encodeProof(0), 2, tree.root, '0x', 0),
    ).to.be.revertedWithCustomError(verifier, 'EmptyLeafPayload');

    // 6. Second-preimage attack: try passing (level0[0] || level0[1]) as a leaf at depth 1
    //    Even if someone sets expectedDepth = 1, domain prefix 0x00 vs 0x01 prevents forgery!
    const internalPreimage = ethers.concat([tree.levels[0][0], tree.levels[0][1]]);
    const forgedDepth1Proof = ethers.concat([ethers.toBeHex(1, 2), tree.levels[1][1]]);
    await expect(
      verifier.verifyEncodedProof(forgedDepth1Proof, 1, tree.root, internalPreimage, 0),
    ).to.be.revertedWithCustomError(verifier, 'InvalidMerkleProof');
  });

  it('anchors finalized roots via quorum, rejects equivocation, and enforces leaf replay protection', async function () {
    const { verifier, relayer, validators } = await deployFixture();

    const payloads = ['0x1111', '0x2222', '0x3333', '0x4444'];
    const tree = buildDomainSeparatedTree(payloads);

    // Unfinalized block 998 (finalized = 1000, confirmations = 5 -> needs <= 995) fails
    const unfinalizedDigest = await verifier.computeRootAttestationDigest(
      SOURCE_CHAIN,
      998,
      tree.root,
      tree.depth,
    );
    await expect(
      verifier
        .connect(relayer)
        .anchorFinalizedRoot(
          SOURCE_CHAIN,
          998,
          tree.root,
          tree.depth,
          packSortedSignatures(unfinalizedDigest, validators.slice(0, 2)),
        ),
    ).to.be.revertedWithCustomError(verifier, 'SourceBlockNotFinalized');

    // Finalized block 990 succeeds
    const validDigest = await verifier.computeRootAttestationDigest(
      SOURCE_CHAIN,
      990,
      tree.root,
      tree.depth,
    );
    await expect(
      verifier
        .connect(relayer)
        .anchorFinalizedRoot(
          SOURCE_CHAIN,
          990,
          tree.root,
          tree.depth,
          packSortedSignatures(validDigest, validators.slice(0, 2)),
        ),
    ).to.emit(verifier, 'MerkleRootAnchored');

    // Equivocating root at same block 990 rejected
    const evilRoot = ethers.keccak256('0xdeadbeef');
    const evilDigest = await verifier.computeRootAttestationDigest(
      SOURCE_CHAIN,
      990,
      evilRoot,
      tree.depth,
    );
    await expect(
      verifier
        .connect(relayer)
        .anchorFinalizedRoot(
          SOURCE_CHAIN,
          990,
          evilRoot,
          tree.depth,
          packSortedSignatures(evilDigest, validators.slice(0, 2)),
        ),
    ).to.be.revertedWithCustomError(verifier, 'EquivocatingMerkleRoot');

    // Consume leaf 1 -> succeeds
    const proof1 = tree.encodeProof(1);
    await expect(
      verifier.connect(relayer).verifyAndConsumeLeaf(SOURCE_CHAIN, 990, 1, payloads[1], proof1),
    ).to.emit(verifier, 'MerkleLeafConsumed');
    expect(await verifier.totalVerifiedLeaves()).to.equal(1n);

    // Replay leaf 1 -> rejected, accounting unchanged
    await expect(
      verifier.connect(relayer).verifyAndConsumeLeaf(SOURCE_CHAIN, 990, 1, payloads[1], proof1),
    ).to.be.revertedWithCustomError(verifier, 'LeafAlreadyConsumed');
    expect(await verifier.totalVerifiedLeaves()).to.equal(1n);

    // Malformed proof against anchored root -> rejected, accounting unchanged
    await expect(
      verifier
        .connect(relayer)
        .verifyAndConsumeLeaf(SOURCE_CHAIN, 990, 2, payloads[2], ethers.concat([proof1, '0x00'])),
    ).to.be.revertedWithCustomError(verifier, 'MalformedNodeEncodingLength');
    expect(await verifier.totalVerifiedLeaves()).to.equal(1n);
  });
});
