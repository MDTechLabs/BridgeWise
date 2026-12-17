import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const SOURCE_CHAIN = 1n;

async function increaseTime(seconds: number) {
  await ethers.provider.send('evm_increaseTime', [seconds]);
  await ethers.provider.send('evm_mine', []);
}

async function latestTimestamp(): Promise<number> {
  const block = await ethers.provider.getBlock('latest');
  return block!.timestamp;
}

async function deployFixture(chainOffset = 0n, fundExecutor = true) {
  const [admin, user, provider, other] = await ethers.getSigners();
  const chainId = (await ethers.provider.getNetwork()).chainId;

  const Token = await ethers.getContractFactory('MockAllowlistToken');
  const token = await Token.deploy();
  await token.waitForDeployment();

  const Executor = await ethers.getContractFactory('MockRouteExecutor');
  const executor = await Executor.deploy();
  await executor.waitForDeployment();

  const Registry = await ethers.getContractFactory('RouteQuoteRegistry');
  const registry = await Registry.deploy(
    admin.address,
    chainId + chainOffset,
    await executor.getAddress(),
  );
  await registry.waitForDeployment();

  await registry.connect(admin).setProvider(provider.address, true);
  await registry.connect(admin).setChainSupported(SOURCE_CHAIN, true);
  await registry.connect(admin).setChainSupported(chainId + chainOffset, true);
  await registry.connect(admin).setTokenSupported(await token.getAddress(), true);

  if (fundExecutor) {
    await token.mint(await executor.getAddress(), ethers.parseEther('1000'));
  }

  return { registry, token, executor, admin, user, provider, other, chainId };
}

let nonce = 1;
async function submitQuote(
  registry: any,
  provider: any,
  token: any,
  overrides: Record<string, unknown> = {},
) {
  const now = await latestTimestamp();
  const args = {
    sourceChainId: SOURCE_CHAIN,
    sourceToken: await token.getAddress(),
    destToken: await token.getAddress(),
    amountIn: ethers.parseEther('10'),
    amountOut: ethers.parseEther('9.9'),
    feeAmount: ethers.parseEther('0.1'),
    minAmountOut: ethers.parseEther('9'),
    issuedAt: BigInt(now),
    validUntil: BigInt(now + 120),
    nonce: BigInt(nonce++),
    ...overrides,
  };
  await registry.connect(provider).submitQuote(
    args.sourceChainId,
    args.sourceToken,
    args.destToken,
    args.amountIn,
    args.amountOut,
    args.feeAmount,
    args.minAmountOut,
    args.issuedAt,
    args.validUntil,
    args.nonce,
  );
  const quoteId = await registry['routeId'](Object.values({
    quoteId: 0n,
    provider: provider.address,
    sourceChainId: args.sourceChainId,
    destChainId: await registry.destinationChainId(),
    sourceToken: args.sourceToken,
    destToken: args.destToken,
    amountIn: args.amountIn,
    amountOut: args.amountOut,
    feeAmount: args.feeAmount,
    minAmountOut: args.minAmountOut,
    issuedAt: args.issuedAt,
    validUntil: args.validUntil,
    nonce: args.nonce,
    consumed: false,
    cancelled: false,
  }));
  return { quoteId, args };
}

describe('RouteQuoteRegistry', function () {
  it('executes a valid quote exactly once and splits principal from fee', async function () {
    const { registry, token, user, provider } = await deployFixture();
    const { quoteId } = await submitQuote(registry, provider, token);

    const [principal, fee, estimatedReceived, minimumReceived] =
      await registry.quoteBreakdown(quoteId);
    expect(principal).to.equal(ethers.parseEther('10'));
    expect(fee).to.equal(ethers.parseEther('0.1'));
    expect(estimatedReceived).to.equal(ethers.parseEther('9.8'));
    expect(minimumReceived).to.equal(ethers.parseEther('9'));

    await expect(
      registry
        .connect(user)
        .executeQuote(quoteId, ethers.parseEther('9.9')),
    )
      .to.emit(registry, 'QuoteExecuted')
      .withArgs(
        quoteId,
        provider.address,
        ethers.parseEther('10'),
        ethers.parseEther('0.1'),
        ethers.parseEther('9.8'),
        ethers.parseEther('9'),
        ethers.parseEther('9.9'),
      );

    expect(await token.balanceOf(user.address)).to.equal(ethers.parseEther('9.8'));
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWithCustomError(registry, 'QuoteAlreadyConsumed');
  });

  it('rejects stale quotes', async function () {
    const { registry, token, user, provider } = await deployFixture();
    const { quoteId } = await submitQuote(registry, provider, token, {
      validUntil: BigInt((await latestTimestamp()) + 30),
    });
    await increaseTime(60);
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWithCustomError(registry, 'StaleQuote');
  });

  it('rejects malformed provider responses', async function () {
    const { registry, token, provider, chainId } = await deployFixture();
    const now = BigInt(await latestTimestamp());
    const base = {
      sourceChainId: SOURCE_CHAIN,
      sourceToken: await token.getAddress(),
      destToken: await token.getAddress(),
      amountIn: ethers.parseEther('1'),
      amountOut: ethers.parseEther('1'),
      feeAmount: 0n,
      minAmountOut: ethers.parseEther('0.9'),
      issuedAt: now,
      validUntil: now + 60n,
      nonce: 900n,
    };
    const submit = (overrides: Record<string, unknown>) => {
      const a = { ...base, ...overrides };
      return registry.connect(provider).submitQuote(
        a.sourceChainId, a.sourceToken, a.destToken, a.amountIn, a.amountOut,
        a.feeAmount, a.minAmountOut, a.issuedAt, a.validUntil, a.nonce,
      );
    };

    await expect(submit({ amountOut: 0n })).to.be.revertedWithCustomError(
      registry,
      'InvalidAmounts',
    );
    await expect(submit({ minAmountOut: ethers.parseEther('2') })).to.be.revertedWithCustomError(
      registry,
      'InvalidAmounts',
    );
    await expect(submit({ validUntil: now })).to.be.revertedWithCustomError(
      registry,
      'InvalidWindow',
    );
    await expect(submit({ issuedAt: now + 10n })).to.be.revertedWithCustomError(
      registry,
      'InvalidWindow',
    );
    await expect(submit({ validUntil: now + 3600n })).to.be.revertedWithCustomError(
      registry,
      'WindowTooLong',
    );
    await expect(submit({ sourceChainId: 777n })).to.be.revertedWithCustomError(
      registry,
      'UnsupportedChain',
    );
    await expect(
      submit({ sourceToken: ethers.Wallet.createRandom().address }),
    ).to.be.revertedWithCustomError(registry, 'UnsupportedToken');

    await submit({ nonce: 901n });
    await expect(submit({ nonce: 901n })).to.be.revertedWithCustomError(
      registry,
      'InvalidNonce',
    );

    // Only registered providers may quote.
    const { other } = await deployFixture();
    await expect(
      registry.connect(other).submitQuote(
        SOURCE_CHAIN, await token.getAddress(), await token.getAddress(),
        ethers.parseEther('1'), ethers.parseEther('1'), 0n, ethers.parseEther('0.9'),
        now, now + 60n, 902n,
      ),
    ).to.be.revertedWithCustomError(registry, 'NotProvider');

    // Keep chainId referenced for clarity of the destination binding.
    expect(chainId).to.be.greaterThan(0n);
  });

  it('rejects quotes that no longer meet provider, chain or slippage conditions', async function () {
    const { registry, token, user, provider, admin } = await deployFixture();
    const { quoteId } = await submitQuote(registry, provider, token);

    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('8')),
    ).to.be.revertedWithCustomError(registry, 'SlippageExceeded');

    await registry.connect(admin).setProvider(provider.address, false);
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWithCustomError(registry, 'ProviderNotSupported');
  });

  it('revalidates the destination chain', async function () {
    const { registry, token, user, provider } = await deployFixture(1n);
    const { quoteId } = await submitQuote(registry, provider, token);
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWithCustomError(registry, 'WrongChain');
  });

  it('keeps the quote retryable after a reverted or unfunded execution', async function () {
    const { registry, token, executor, user, provider } = await deployFixture();
    const { quoteId } = await submitQuote(registry, provider, token);

    await executor.setShouldRevert(true);
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWith('execution reverted');
    expect((await registry.getQuote(quoteId)).consumed).to.equal(false);

    await executor.setShouldRevert(false);
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.emit(registry, 'QuoteExecuted');
  });

  it('keeps the quote retryable when the executor lacks liquidity', async function () {
    const { registry, token, executor, user, provider } = await deployFixture(
      0n,
      false,
    );
    const { quoteId } = await submitQuote(registry, provider, token);

    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWith('balance');
    expect((await registry.getQuote(quoteId)).consumed).to.equal(false);

    await token.mint(await executor.getAddress(), ethers.parseEther('100'));
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.emit(registry, 'QuoteExecuted');
  });

  it('cannot execute a cancelled quote', async function () {
    const { registry, token, user, provider } = await deployFixture();
    const { quoteId } = await submitQuote(registry, provider, token);
    await registry.connect(provider).cancelQuote(quoteId);
    await expect(
      registry.connect(user).executeQuote(quoteId, ethers.parseEther('9.9')),
    ).to.be.revertedWithCustomError(registry, 'QuoteCancelled');
  });
});
