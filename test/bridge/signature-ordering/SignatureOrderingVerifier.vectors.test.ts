import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const vectorsUrl = new URL('./vectors/signature-ordering-vectors.json', import.meta.url);
const vectors = JSON.parse(readFileSync(fileURLToPath(vectorsUrl), 'utf8'));

function packSignatures(signatures: Array<{ r: string; s: string; v: number }>): string {
  let packed = '0x';
  for (const sig of signatures) {
    packed += sig.r.slice(2) + sig.s.slice(2) + sig.v.toString(16).padStart(2, '0');
  }
  return packed;
}

describe('SignatureOrderingVerifier — Deterministic Cross-Implementation Vectors', function () {
  it('reproduces committed EIP-712 messageId, domain separator, message hash and digest on-chain', async function () {
    const [admin, guardian, executor] = await ethers.getSigners();
    const signers = vectors.signatures.map((s: any) => s.signer);
    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(admin.address, guardian.address, signers, 2);
    await verifier.waitForDeployment();

    const d = vectors.domain;
    const m = vectors.message;
    const expectedMessageId = await verifier.computeMessageId(
      BigInt(m.sourceChainId),
      BigInt(m.targetChainId),
      m.sender,
      BigInt(m.nonce),
    );
    expect(expectedMessageId).to.equal(vectors.derived.messageId);
    expect(expectedMessageId).to.equal(m.messageId);

    const domainSeparator = await verifier.computeDomainSeparator(
      BigInt(d.sourceChainId),
      BigInt(d.targetChainId),
      d.bridgeAddress,
    );
    expect(domainSeparator).to.equal(vectors.derived.domainSeparator);

    const messageHash = await verifier.hashMessage(m);
    expect(messageHash).to.equal(vectors.derived.messageHash);

    const digest = ethers.keccak256(
      ethers.concat(['0x1901', domainSeparator, messageHash]),
    );
    expect(digest).to.equal(vectors.derived.digest);
  });

  it('accepts the committed ordered quorum and recovers every vector signer', async function () {
    const [admin, guardian] = await ethers.getSigners();
    const signers = vectors.signatures.map((s: any) => s.signer);
    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(admin.address, guardian.address, signers, 2);
    await verifier.waitForDeployment();

    const packed = packSignatures(vectors.signatures);
    const recovered = await verifier.verifyOrderedSignatures(vectors.derived.digest, packed);
    expect(recovered).to.deep.equal(signers);
    expect(recovered).to.deep.equal(vectors.recoverCheck);
  });

  it('rejects the committed vectors when reordered or duplicated', async function () {
    const [admin, guardian] = await ethers.getSigners();
    const signers = vectors.signatures.map((s: any) => s.signer);
    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(admin.address, guardian.address, signers, 2);
    await verifier.waitForDeployment();

    const reversed = [...vectors.signatures].reverse();
    await expect(
      verifier.verifyOrderedSignatures(vectors.derived.digest, packSignatures(reversed)),
    ).to.be.revertedWithCustomError(verifier, 'NonAscendingSigners');

    const duplicated = [vectors.signatures[0], vectors.signatures[0], vectors.signatures[1]];
    await expect(
      verifier.verifyOrderedSignatures(vectors.derived.digest, packSignatures(duplicated)),
    ).to.be.revertedWithCustomError(verifier, 'DuplicateSigner')
      .withArgs(1, vectors.signatures[0].signer);
  });

  it('produces a different digest for a different source chain (lane binding)', async function () {
    const [admin, guardian] = await ethers.getSigners();
    const signers = vectors.signatures.map((s: any) => s.signer);
    const Verifier = await ethers.getContractFactory('SignatureOrderingVerifier');
    const verifier = await Verifier.deploy(admin.address, guardian.address, signers, 2);
    await verifier.waitForDeployment();

    const d = vectors.domain;
    const otherDomain = await verifier.computeDomainSeparator(
      BigInt(d.sourceChainId) + 1n,
      BigInt(d.targetChainId),
      d.bridgeAddress,
    );
    expect(otherDomain).to.not.equal(vectors.derived.domainSeparator);

    const otherDigest = ethers.keccak256(
      ethers.concat(['0x1901', otherDomain, vectors.derived.messageHash]),
    );
    await expect(
      verifier.verifyOrderedSignatures(otherDigest, packSignatures(vectors.signatures)),
    ).to.be.revertedWithCustomError(verifier, 'UnauthorizedSigner');
  });
});
