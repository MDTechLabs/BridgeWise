import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

describe('CanonicalBridgeBurn — Canonical-Bridge-Scoped Burn Authorization & Accounting Safety', function () {
  const DEST_CHAIN = 42161n;
  const FEE_BPS = 50n; // 0.50%

  async function deployPair(underlyingDecimals = 18, wrappedDecimals = 18, feeBps = FEE_BPS) {
    const [admin, guardian, operator, userA, userB, attacker, fakeBridge, treasury] =
      await ethers.getSigners();

    const Underlying = await ethers.getContractFactory('MockStandardERC20');
    const underlying = await Underlying.deploy('Mock USDC', 'mUSDC', underlyingDecimals);
    await underlying.waitForDeployment();

    // Precompute controller address or deploy wrapped with admin as initial bridge then migrate?
    // Even cleaner: deploy wrapped with a placeholder or predict address via nonce!
    const nonce = await ethers.provider.getTransactionCount(admin.address);
    const predictedController = ethers.getCreateAddress({ from: admin.address, nonce: nonce + 1 });

    const Wrapped = await ethers.getContractFactory('CanonicalBurnableWrappedToken');
    const wrapped = await Wrapped.connect(admin).deploy(
      'Bridged Mock USDC',
      'bwUSDC',
      wrappedDecimals,
      admin.address,
      predictedController,
    );
    await wrapped.waitForDeployment();

    const Controller = await ethers.getContractFactory('CanonicalBridgeBurnController');
    const controller = await Controller.connect(admin).deploy(
      await underlying.getAddress(),
      await wrapped.getAddress(),
      underlyingDecimals,
      wrappedDecimals,
      admin.address,
      guardian.address,
      operator.address,
      feeBps,
    );
    await controller.waitForDeployment();

    expect(await controller.getAddress()).to.equal(predictedController);
    expect(await wrapped.canonicalBridge()).to.equal(predictedController);

    return {
      underlying,
      wrapped,
      controller,
      admin,
      guardian,
      operator,
      userA,
      userB,
      attacker,
      fakeBridge,
      treasury,
    };
  }

  it('scopes burn authorization strictly to the canonical bridge and permanently disables direct burn / burnFrom', async function () {
    const f = await deployPair(18, 18);
    const amount = ethers.parseEther('100');

    await f.underlying.mint(f.userA.address, amount);
    await f.underlying.connect(f.userA).approve(await f.controller.getAddress(), amount);
    await f.controller.connect(f.userA).depositAndMint(amount, f.userA.address);

    // Direct self-burn MUST revert
    await expect(f.wrapped.connect(f.userA).burn(10n)).to.be.revertedWithCustomError(
      f.wrapped,
      'DirectBurnDisabled',
    );

    // Direct burnFrom MUST revert even with allowance
    await f.wrapped.connect(f.userA).approve(f.fakeBridge.address, amount);
    await expect(
      f.wrapped.connect(f.fakeBridge).burnFrom(f.userA.address, 10n),
    ).to.be.revertedWithCustomError(f.wrapped, 'DirectBurnDisabled');

    // Non-canonical bridge calling bridgeBurn or bridgeMint MUST revert
    await expect(
      f.wrapped.connect(f.fakeBridge).bridgeBurn(f.userA.address, 10n, ethers.id('b1')),
    ).to.be.revertedWithCustomError(f.wrapped, 'UnauthorizedBridge');

    await expect(
      f.wrapped.connect(f.admin).bridgeBurn(f.userA.address, 10n, ethers.id('b2')),
    ).to.be.revertedWithCustomError(f.wrapped, 'UnauthorizedBridge');

    await expect(
      f.wrapped.connect(f.admin).bridgeMint(f.attacker.address, 10n, ethers.id('m1')),
    ).to.be.revertedWithCustomError(f.wrapped, 'UnauthorizedBridge');
  });

  it('enforces 2-step timelocked canonical bridge migration and revokes old bridge immediately on execution', async function () {
    const f = await deployPair(18, 18);
    const delay = await f.wrapped.MIGRATION_DELAY();

    await f.wrapped.connect(f.admin).proposeCanonicalBridge(f.fakeBridge.address);

    // Too early -> reverts
    await expect(
      f.wrapped.connect(f.admin).executeCanonicalBridgeMigration(),
    ).to.be.revertedWithCustomError(f.wrapped, 'MigrationTimelockActive');

    await ethers.provider.send('evm_increaseTime', [Number(delay) + 1]);
    await ethers.provider.send('evm_mine', []);

    await expect(f.wrapped.connect(f.admin).executeCanonicalBridgeMigration())
      .to.emit(f.wrapped, 'CanonicalBridgeMigrated')
      .withArgs(await f.controller.getAddress(), f.fakeBridge.address);

    expect(await f.wrapped.canonicalBridge()).to.equal(f.fakeBridge.address);

    // Old controller can no longer mint
    await f.underlying.mint(f.userA.address, 1000n);
    await f.underlying.connect(f.userA).approve(await f.controller.getAddress(), 1000n);
    await expect(
      f.controller.connect(f.userA).depositAndMint(1000n, f.userA.address),
    ).to.be.revertedWithCustomError(f.wrapped, 'UnauthorizedBridge');
  });

  it('preserves exact accounting across deposit, burn, fee, release, refund, and prevents duplicate execution', async function () {
    const f = await deployPair(18, 18, 100n); // 1% fee
    const depositAmt = ethers.parseEther('100');

    await f.underlying.mint(f.userA.address, depositAmt);
    await f.underlying.connect(f.userA).approve(await f.controller.getAddress(), depositAmt);
    await f.controller.connect(f.userA).depositAndMint(depositAmt, f.userA.address);

    // Burn 40 -> fee = 0.4, net = 39.6
    const burnAmt1 = ethers.parseEther('40');
    await f.wrapped.connect(f.userA).approve(await f.controller.getAddress(), depositAmt);
    const tx1 = await f.controller
      .connect(f.userA)
      .initiateBurnForRelease(burnAmt1, f.userB.address, DEST_CHAIN);
    const receipt1 = await tx1.wait();
    const burnEvent1 = receipt1!.logs
      .map((l: any) => {
        try {
          return f.controller.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((e: any) => e && e.name === 'BurnInitiated');
    const burnId1 = burnEvent1!.args.burnId;

    // Finalize release 1
    await f.controller.connect(f.operator).finalizeRelease(burnId1);
    expect(await f.underlying.balanceOf(f.userB.address)).to.equal(ethers.parseEther('39.6'));

    // Duplicate finalize MUST revert
    await expect(
      f.controller.connect(f.operator).finalizeRelease(burnId1),
    ).to.be.revertedWithCustomError(f.controller, 'InvalidBurnState');

    // Refund after finalize MUST revert
    await expect(
      f.controller.connect(f.operator).refundFailedBurn(burnId1),
    ).to.be.revertedWithCustomError(f.controller, 'InvalidBurnState');

    // Burn 20 and refund -> re-mints wrapped back to userA and reverses fee
    const burnAmt2 = ethers.parseEther('20');
    const tx2 = await f.controller
      .connect(f.userA)
      .initiateBurnForRelease(burnAmt2, f.userB.address, DEST_CHAIN);
    const receipt2 = await tx2.wait();
    const burnEvent2 = receipt2!.logs
      .map((l: any) => {
        try {
          return f.controller.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((e: any) => e && e.name === 'BurnInitiated');
    const burnId2 = burnEvent2!.args.burnId;

    await f.controller.connect(f.operator).refundFailedBurn(burnId2);
    expect(await f.wrapped.balanceOf(f.userA.address)).to.equal(ethers.parseEther('60'));

    // Duplicate refund MUST revert (no excess supply)
    await expect(
      f.controller.connect(f.operator).refundFailedBurn(burnId2),
    ).to.be.revertedWithCustomError(f.controller, 'InvalidBurnState');

    const [supplyOk] = await f.wrapped.checkSupplyInvariant();
    expect(supplyOk).to.equal(true);
    const rep = await f.controller.reconcile();
    expect(rep.isSolvent).to.equal(true);
    expect(rep.accruedProtocolFees).to.equal(ethers.parseEther('0.4'));
  });

  it('prevents admin and rescue paths from withdrawing assets backing user claims or refunds', async function () {
    const f = await deployPair(18, 18, 100n);
    const depositAmt = ethers.parseEther('50');

    await f.underlying.mint(f.userA.address, depositAmt);
    await f.underlying.connect(f.userA).approve(await f.controller.getAddress(), depositAmt);
    await f.controller.connect(f.userA).depositAndMint(depositAmt, f.userA.address);

    // Rescue with 0 surplus MUST revert
    await expect(
      f.controller
        .connect(f.admin)
        .rescueExcessTokens(await f.underlying.getAddress(), f.treasury.address, 1n),
    ).to.be.revertedWithCustomError(f.controller, 'ExceedsRescuableSurplus');

    // Accidental direct transfer of 5 tokens into controller creates 5 surplus
    const surplus = ethers.parseEther('5');
    await f.underlying.mint(await f.controller.getAddress(), surplus);

    // Attempting to rescue 5 + 1 wei MUST revert
    await expect(
      f.controller
        .connect(f.admin)
        .rescueExcessTokens(await f.underlying.getAddress(), f.treasury.address, surplus + 1n),
    ).to.be.revertedWithCustomError(f.controller, 'ExceedsRescuableSurplus');

    // Rescuing exact surplus succeeds without touching user backing
    await f.controller
      .connect(f.admin)
      .rescueExcessTokens(await f.underlying.getAddress(), f.treasury.address, surplus);
    expect(await f.underlying.balanceOf(f.treasury.address)).to.equal(surplus);
    expect((await f.controller.reconcile()).isSolvent).to.equal(true);
  });

  it('handles decimal mismatches (6<->18 and 18<->6), dust, zero amounts, and rounding safely', async function () {
    // Case A: 6-decimal underlying (USDC) -> 18-decimal wrapped
    const up = await deployPair(6, 18, 50n);
    await expect(
      up.controller.connect(up.userA).depositAndMint(0n, up.userA.address),
    ).to.be.revertedWithCustomError(up.controller, 'ZeroAmount');

    const oneUsdc = 1_000_000n;
    await up.underlying.mint(up.userA.address, oneUsdc);
    await up.underlying.connect(up.userA).approve(await up.controller.getAddress(), oneUsdc);
    await up.controller.connect(up.userA).depositAndMint(oneUsdc, up.userA.address);
    expect(await up.wrapped.balanceOf(up.userA.address)).to.equal(ethers.parseEther('1'));

    // Dust burn (1 wei of 18-dec wrapped -> 0 in 6-dec underlying) MUST revert
    await up.wrapped.connect(up.userA).approve(await up.controller.getAddress(), 1n);
    await expect(
      up.controller.connect(up.userA).initiateBurnForRelease(1n, up.userB.address, DEST_CHAIN),
    ).to.be.revertedWithCustomError(up.controller, 'DustAmountZeroOutput');

    // Case B: 18-decimal underlying -> 6-decimal wrapped (tracks dust remainder explicitly)
    const down = await deployPair(18, 6, 0n);
    const withDust = 1_000_000_000_000n + 12345n; // 1 unit of 6-dec + 12345 wei dust
    await down.underlying.mint(down.userA.address, withDust);
    await down.underlying.connect(down.userA).approve(await down.controller.getAddress(), withDust);
    await down.controller.connect(down.userA).depositAndMint(withDust, down.userA.address);

    expect(await down.wrapped.balanceOf(down.userA.address)).to.equal(1n);
    expect(await down.controller.lockedDustUnderlying()).to.equal(12345n);
    expect((await down.controller.reconcile()).isSolvent).to.equal(true);
  });

  it('handles fee-on-transfer tokens, void-return USDT-style tokens, and detects negative rebase via reconciliation pause', async function () {
    const [admin, guardian, operator, userA, userB] = await ethers.getSigners();

    // 1. Fee-on-transfer token (2% transfer fee)
    const Fot = await ethers.getContractFactory('MockFeeOnTransferERC20');
    const fot = await Fot.deploy(18, 200);
    await fot.waitForDeployment();

    const nonce1 = await ethers.provider.getTransactionCount(admin.address);
    const pred1 = ethers.getCreateAddress({ from: admin.address, nonce: nonce1 + 1 });
    const Wrapped = await ethers.getContractFactory('CanonicalBurnableWrappedToken');
    const w1 = await Wrapped.connect(admin).deploy('wFOT', 'wFOT', 18, admin.address, pred1);
    const Controller = await ethers.getContractFactory('CanonicalBridgeBurnController');
    const c1 = await Controller.connect(admin).deploy(
      await fot.getAddress(),
      await w1.getAddress(),
      18,
      18,
      admin.address,
      guardian.address,
      operator.address,
      0,
    );

    const nominal = ethers.parseEther('100');
    await fot.mint(userA.address, nominal);
    await fot.connect(userA).approve(await c1.getAddress(), nominal);
    await c1.connect(userA).depositAndMint(nominal, userA.address);

    // Minted strictly equals actual received (98, not nominal 100)
    expect(await w1.balanceOf(userA.address)).to.equal(ethers.parseEther('98'));
    expect((await c1.reconcile()).isSolvent).to.equal(true);

    // 2. Void-return + rebasing token
    const NoRet = await ethers.getContractFactory('MockNoReturnAndRebasingERC20');
    const noRet = await NoRet.deploy(6);
    await noRet.waitForDeployment();

    const nonce2 = await ethers.provider.getTransactionCount(admin.address);
    const pred2 = ethers.getCreateAddress({ from: admin.address, nonce: nonce2 + 1 });
    const w2 = await Wrapped.connect(admin).deploy('wUSDT', 'wUSDT', 6, admin.address, pred2);
    const c2 = await Controller.connect(admin).deploy(
      await noRet.getAddress(),
      await w2.getAddress(),
      6,
      6,
      admin.address,
      guardian.address,
      operator.address,
      0,
    );

    await noRet.mint(userA.address, 10_000_000n);
    await noRet.connect(userA).approve(await c2.getAddress(), 10_000_000n);
    await c2.connect(userA).depositAndMint(10_000_000n, userA.address);
    expect(await w2.balanceOf(userA.address)).to.equal(10_000_000n);

    // Simulate external balance shrinkage -> reconciliation detects deficit and pauses
    await noRet.simulateNegativeRebase(await c2.getAddress(), 1_000_000n);
    const repBefore = await c2.reconcile();
    expect(repBefore.isSolvent).to.equal(false);
    expect(repBefore.deficit).to.equal(1_000_000n);

    await expect(c2.connect(userB).reconcileAndPauseIfInsolvent())
      .to.emit(c2, 'ReconciliationDeficitDetected')
      .withArgs(10_000_000n, 9_000_000n, 1_000_000n);
    expect(await c2.paused()).to.equal(true);

    // Admin cannot unpause while insolvent
    await expect(c2.connect(admin).unpause()).to.be.revertedWithCustomError(
      c2,
      'AccountingInsolvent',
    );
  });
});
