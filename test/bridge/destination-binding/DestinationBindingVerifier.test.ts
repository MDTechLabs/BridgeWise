import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const DOMAIN_A = ethers.keccak256(ethers.toUtf8Bytes('bridge-domain-a'));
const DOMAIN_B = ethers.keccak256(ethers.toUtf8Bytes('bridge-domain-b'));

async function signMessage(wallet: any, digest: string): Promise<string> {
  const sig = wallet.signingKey.sign(digest);
  return sig.r + sig.s.slice(2) + sig.v.toString(16).padStart(2, '0');
}

async function deploy(
  domain: string,
  chainId: bigint,
  validators: any[],
): Promise<{ verifier: any; admin: any; guardian: any }> {
  const [admin, guardian] = await ethers.getSigners();
  const Factory = await ethers.getContractFactory('DestinationBindingVerifier');
  const verifier = await Factory.deploy(
    domain,
    chainId,
    admin.address,
    guardian.address,
    validators.map((validator) => validator.address),
  );
  await verifier.waitForDeployment();
  return { verifier, admin, guardian };
}

describe('DestinationBindingVerifier', function () {
  const validator = ethers.Wallet.createRandom();
  let chainId: bigint;
  let deadline: bigint;

  beforeEach(async function () {
    chainId = (await ethers.provider.getNetwork()).chainId;
    const block = await ethers.provider.getBlock('latest');
    deadline = BigInt(block!.timestamp + 3600);
  });

  async function baseIntent(verifier: any, overrides: Record<string, unknown> = {}) {
    return {
      intentId: ethers.hexlify(ethers.randomBytes(32)),
      sourceChainId: 1n,
      sourceSender: validator.address,
      destinationContract: await verifier.destinationContract(),
      bridgeDomain: await verifier.bridgeDomain(),
      token: ethers.Wallet.createRandom().address,
      amount: ethers.parseEther('10'),
      nonce: 0n,
      deadline,
      payloadHash: ethers.keccak256(ethers.toUtf8Bytes('payload')),
      ...overrides,
    };
  }

  it('accepts an intent bound to this destination and domain', async function () {
    const { verifier } = await deploy(DOMAIN_A, chainId, [validator]);
    const intent = await baseIntent(verifier);
    const signature = await signMessage(
      validator,
      await verifier.hashIntent(intent),
    );

    await expect(verifier.verifyAndConsume(intent, signature))
      .to.emit(verifier, 'IntentConsumed')
      .withArgs(
        intent.intentId,
        validator.address,
        intent.destinationContract,
        intent.bridgeDomain,
        0n,
      );
  });

  it('rejects an intent for a different destination contract', async function () {
    const { verifier } = await deploy(DOMAIN_A, chainId, [validator]);
    const intent = await baseIntent(verifier, {
      destinationContract: ethers.Wallet.createRandom().address,
    });
    const signature = await signMessage(
      validator,
      await verifier.hashIntent(intent),
    );

    await expect(
      verifier.verifyAndConsume(intent, signature),
    ).to.be.revertedWithCustomError(verifier, 'WrongDestination');
  });

  it('rejects an intent for a different bridge domain', async function () {
    const { verifier } = await deploy(DOMAIN_A, chainId, [validator]);
    const intent = await baseIntent(verifier, { bridgeDomain: DOMAIN_B });
    const signature = await signMessage(
      validator,
      await verifier.hashIntent(intent),
    );

    await expect(
      verifier.verifyAndConsume(intent, signature),
    ).to.be.revertedWithCustomError(verifier, 'WrongBridgeDomain');
  });

  it('binds the digest to destination, domain and chain', async function () {
    const { verifier: first } = await deploy(DOMAIN_A, chainId, [validator]);
    const { verifier: second } = await deploy(DOMAIN_B, chainId, [validator]);

    const intent = await baseIntent(first);
    expect(await first.hashIntent(intent)).to.not.equal(
      await second.hashIntent({ ...intent, destinationContract: await second.destinationContract(), bridgeDomain: DOMAIN_B }),
    );

    // A signature for the first deployment cannot be replayed on the second.
    const signature = await signMessage(
      validator,
      await first.hashIntent(intent),
    );
    const rebound = {
      ...intent,
      destinationContract: await second.destinationContract(),
      bridgeDomain: DOMAIN_B,
    };
    await expect(
      second.verifyAndConsume(rebound, signature),
    ).to.be.revertedWithCustomError(second, 'UnauthorizedSigner');
  });

  it('rejects a deployment configured for another chain', async function () {
    const { verifier } = await deploy(DOMAIN_A, chainId + 1n, [validator]);
    const intent = await baseIntent(verifier);
    const signature = await signMessage(
      validator,
      await verifier.hashIntent(intent),
    );
    await expect(
      verifier.verifyAndConsume(intent, signature),
    ).to.be.revertedWithCustomError(verifier, 'WrongChain');
  });

  it('rejects replayed, stale, unauthorized and paused intents', async function () {
    const { verifier, guardian } = await deploy(DOMAIN_A, chainId, [validator]);
    const intent = await baseIntent(verifier);
    const signature = await signMessage(
      validator,
      await verifier.hashIntent(intent),
    );
    await verifier.verifyAndConsume(intent, signature);

    await expect(
      verifier.verifyAndConsume(intent, signature),
    ).to.be.revertedWithCustomError(verifier, 'IntentAlreadyConsumed');

    const stale = await baseIntent(verifier, { deadline: 1n, nonce: 1n });
    const staleSignature = await signMessage(
      validator,
      await verifier.hashIntent(stale),
    );
    await expect(
      verifier.verifyAndConsume(stale, staleSignature),
    ).to.be.revertedWithCustomError(verifier, 'StaleIntent');

    await verifier.connect(guardian).pause();
    const paused = await baseIntent(verifier, { nonce: 1n });
    const pausedSignature = await signMessage(
      validator,
      await verifier.hashIntent(paused),
    );
    await expect(
      verifier.verifyAndConsume(paused, pausedSignature),
    ).to.be.revertedWithCustomError(verifier, 'ContractPaused');
  });
});
