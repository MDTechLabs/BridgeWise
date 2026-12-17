import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const TESTNET = 0;
const MAINNET = 1;

interface Message {
  messageId: string;
  sender: string;
  recipient: string;
  amount: bigint;
  nonce: bigint;
  deadline: bigint;
  payloadHash: string;
}

async function signMessage(wallet: any, digest: string): Promise<string> {
  const sig = wallet.signingKey.sign(digest);
  return sig.r + sig.s.slice(2) + sig.v.toString(16).padStart(2, '0');
}

async function deployGuard(
  environment: number,
  validators: any[],
): Promise<{ guard: any; admin: any; guardian: any }> {
  const [admin, guardian] = await ethers.getSigners();
  const Guard = await ethers.getContractFactory('EnvironmentReplayGuard');
  const guard = await Guard.deploy(
    environment,
    admin.address,
    guardian.address,
    validators.map((validator) => validator.address),
  );
  await guard.waitForDeployment();
  return { guard, admin, guardian };
}

describe('EnvironmentReplayGuard', function () {
  const validator1 = ethers.Wallet.createRandom();
  const validator2 = ethers.Wallet.createRandom();
  let deadline: bigint;

  beforeEach(async function () {
    const block = await ethers.provider.getBlock('latest');
    deadline = BigInt(block!.timestamp + 3600);
  });

  function baseMessage(overrides: Partial<Message> = {}): Message {
    return {
      messageId: ethers.hexlify(ethers.randomBytes(32)),
      sender: validator2.address,
      recipient: validator1.address,
      amount: ethers.parseEther('1'),
      nonce: 0n,
      deadline,
      payloadHash: ethers.keccak256(ethers.toUtf8Bytes('payload')),
      ...overrides,
    };
  }

  it('accepts a correctly signed attestation for its own environment', async function () {
    const { guard } = await deployGuard(TESTNET, [validator1, validator2]);
    const message = baseMessage();
    const digest = await guard.hashMessage(message, TESTNET);
    const signature = await signMessage(validator1, digest);

    await expect(guard.verifyAndConsume(message, TESTNET, signature))
      .to.emit(guard, 'MessageConsumed')
      .withArgs(message.messageId, validator1.address, TESTNET, 0n);

    expect(await guard.consumed(message.messageId)).to.equal(true);
    expect(await guard.nextNonce(validator1.address)).to.equal(1n);
  });

  it('binds the domain separator to the environment', async function () {
    const { guard } = await deployGuard(TESTNET, [validator1]);
    const testnetSeparator = await guard.domainSeparator(TESTNET);
    const mainnetSeparator = await guard.domainSeparator(MAINNET);

    expect(testnetSeparator).to.not.equal(mainnetSeparator);
    const message = baseMessage();
    expect(await guard.hashMessage(message, TESTNET)).to.not.equal(
      await guard.hashMessage(message, MAINNET),
    );
  });

  it('rejects a mainnet replay of a testnet attestation', async function () {
    const { guard: testnetGuard } = await deployGuard(TESTNET, [validator1]);
    const { guard: mainnetGuard } = await deployGuard(MAINNET, [validator1]);
    const message = baseMessage();

    const testnetSignature = await signMessage(
      validator1,
      await testnetGuard.hashMessage(message, TESTNET),
    );

    // The mainnet deployment refuses to even evaluate a testnet-bound message.
    await expect(
      mainnetGuard.verifyAndConsume(message, TESTNET, testnetSignature),
    ).to.be.revertedWithCustomError(mainnetGuard, 'WrongEnvironment');

    // Re-labelling the message as mainnet invalidates the testnet signature.
    await expect(
      mainnetGuard.verifyAndConsume(message, MAINNET, testnetSignature),
    ).to.be.revertedWithCustomError(mainnetGuard, 'UnauthorizedSigner');
  });

  it('rejects attestations signed for a different bridge deployment', async function () {
    const { guard: first } = await deployGuard(TESTNET, [validator1]);
    const { guard: second } = await deployGuard(TESTNET, [validator1]);
    const message = baseMessage();

    const signature = await signMessage(
      validator1,
      await first.hashMessage(message, TESTNET),
    );
    await expect(
      second.verifyAndConsume(message, TESTNET, signature),
    ).to.be.revertedWithCustomError(second, 'UnauthorizedSigner');
  });

  it('rejects replayed message ids and reused nonces', async function () {
    const { guard } = await deployGuard(TESTNET, [validator1]);
    const message = baseMessage();
    const signature = await signMessage(
      validator1,
      await guard.hashMessage(message, TESTNET),
    );

    await guard.verifyAndConsume(message, TESTNET, signature);

    await expect(
      guard.verifyAndConsume(message, TESTNET, signature),
    ).to.be.revertedWithCustomError(guard, 'MessageAlreadyConsumed');

    const freshMessage = baseMessage({ nonce: 0n });
    const freshSignature = await signMessage(
      validator1,
      await guard.hashMessage(freshMessage, TESTNET),
    );
    await expect(
      guard.verifyAndConsume(freshMessage, TESTNET, freshSignature),
    ).to.be.revertedWithCustomError(guard, 'InvalidNonce');
  });

  it('rejects stale, paused, unauthorized and malformed attestations', async function () {
    const { guard, guardian } = await deployGuard(TESTNET, [validator1]);

    const stale = baseMessage({ deadline: 1n });
    const staleSignature = await signMessage(
      validator1,
      await guard.hashMessage(stale, TESTNET),
    );
    await expect(
      guard.verifyAndConsume(stale, TESTNET, staleSignature),
    ).to.be.revertedWithCustomError(guard, 'StaleMessage');

    await guard.connect(guardian).pause();
    const message = baseMessage();
    const signature = await signMessage(
      validator1,
      await guard.hashMessage(message, TESTNET),
    );
    await expect(
      guard.verifyAndConsume(message, TESTNET, signature),
    ).to.be.revertedWithCustomError(guard, 'ContractPaused');
    await guard.connect(guardian).unpause();

    await expect(
      guard.verifyAndConsume(message, TESTNET, '0x1234'),
    ).to.be.revertedWithCustomError(guard, 'InvalidSignatureLength');

    const outsider = ethers.Wallet.createRandom();
    const outsiderSignature = await signMessage(
      outsider,
      await guard.hashMessage(message, TESTNET),
    );
    await expect(
      guard.verifyAndConsume(message, TESTNET, outsiderSignature),
    ).to.be.revertedWithCustomError(guard, 'UnauthorizedSigner');
  });

  it('honours validator rotation', async function () {
    const { guard } = await deployGuard(TESTNET, [validator1]);
    const message = baseMessage();
    const signature = await signMessage(
      validator1,
      await guard.hashMessage(message, TESTNET),
    );

    await guard.setValidator(validator1.address, false);
    await expect(
      guard.verifyAndConsume(message, TESTNET, signature),
    ).to.be.revertedWithCustomError(guard, 'UnauthorizedSigner');
  });
});
