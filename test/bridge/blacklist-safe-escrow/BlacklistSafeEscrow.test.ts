import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

async function deployFixture() {
  const [admin, alice, bob, carol, alternate] = await ethers.getSigners();

  const Token = await ethers.getContractFactory('MockConditionalToken');
  const token = await Token.deploy();
  await token.waitForDeployment();

  const Escrow = await ethers.getContractFactory('BlacklistSafeEscrow');
  const escrow = await Escrow.deploy(await token.getAddress(), admin.address);
  await escrow.waitForDeployment();

  for (const account of [alice, bob, carol]) {
    await token.mint(account.address, ethers.parseEther('10000'));
    await token.connect(account).approve(await escrow.getAddress(), ethers.MaxUint256);
  }

  return { escrow, token, admin, alice, bob, carol, alternate };
}

describe('BlacklistSafeEscrow', function () {
  it('delivers payouts to a normal recipient', async function () {
    const { escrow, token, alice, bob } = await deployFixture();
    const amount = ethers.parseEther('100');
    await escrow.connect(alice).deposit(amount);

    await expect(escrow.connect(alice).initiatePayout(bob.address, amount))
      .to.emit(escrow, 'PayoutDelivered')
      .withArgs(bob.address, bob.address, amount);

    expect(await escrow.claimable(bob.address)).to.equal(0);
    expect(await token.balanceOf(bob.address)).to.equal(
      ethers.parseEther('10000') + amount,
    );
  });

  it('preserves a blacklisted recipient claim and lets them redirect it', async function () {
    const { escrow, token, alice, bob, alternate } = await deployFixture();
    const amount = ethers.parseEther('250');
    await escrow.connect(alice).deposit(amount);
    await token.setBlacklisted(bob.address, true);

    await expect(escrow.connect(alice).initiatePayout(bob.address, amount))
      .to.emit(escrow, 'PayoutBlocked')
      .withArgs(bob.address, amount);

    expect(await escrow.claimable(bob.address)).to.equal(amount);
    expect(await escrow.totalClaimable()).to.equal(amount);

    // Retry to the blacklisted address still fails and keeps the claim.
    await expect(escrow.connect(bob).retry()).to.emit(escrow, 'PayoutBlocked');
    expect(await escrow.claimable(bob.address)).to.equal(amount);

    // Only the recipient can redirect the claim.
    await expect(escrow.connect(alice).claim(alternate.address)).to.be.revertedWithCustomError(
      escrow,
      'NothingToClaim',
    );

    await expect(escrow.connect(bob).claim(alternate.address))
      .to.emit(escrow, 'PayoutDelivered')
      .withArgs(bob.address, alternate.address, amount);
    expect(await escrow.claimable(bob.address)).to.equal(0);
    expect(await token.balanceOf(alternate.address)).to.equal(amount);
  });

  it('keeps the claim when the alternate address is also blacklisted', async function () {
    const { escrow, token, alice, bob, alternate } = await deployFixture();
    const amount = ethers.parseEther('10');
    await escrow.connect(alice).deposit(amount);
    await token.setBlacklisted(bob.address, true);
    await escrow.connect(alice).initiatePayout(bob.address, amount);
    await token.setBlacklisted(alternate.address, true);

    await expect(escrow.connect(bob).claim(alternate.address)).to.be.revertedWithCustomError(
      escrow,
      'TokenTransferFailed',
    );
    expect(await escrow.claimable(bob.address)).to.equal(amount);
    expect(await escrow.totalClaimable()).to.equal(amount);
  });

  it('never lets rescue touch backing liabilities', async function () {
    const { escrow, token, admin, alice, bob } = await deployFixture();
    const amount = ethers.parseEther('100');
    await escrow.connect(alice).deposit(amount);
    await token.setBlacklisted(bob.address, true);
    await escrow.connect(alice).initiatePayout(bob.address, amount);

    await expect(
      escrow.connect(admin).rescueSurplus(await token.getAddress(), admin.address, 1n),
    ).to.be.revertedWithCustomError(escrow, 'RescueExceedsSurplus');

    await token.mint(await escrow.getAddress(), ethers.parseEther('3'));
    await escrow
      .connect(admin)
      .rescueSurplus(await token.getAddress(), admin.address, ethers.parseEther('3'));
    expect(await token.balanceOf(await escrow.getAddress())).to.equal(amount);
  });

  it('handles duplicate execution and partial failures without erasing liabilities', async function () {
    const { escrow, token, alice, bob } = await deployFixture();
    const amount = ethers.parseEther('40');
    await escrow.connect(alice).deposit(amount);

    await expect(
      escrow.connect(alice).initiatePayout(bob.address, amount + 1n),
    ).to.be.revertedWithCustomError(escrow, 'InsufficientEscrow');

    await escrow.connect(alice).initiatePayout(bob.address, amount);
    await expect(escrow.connect(bob).claim(bob.address)).to.be.revertedWithCustomError(
      escrow,
      'NothingToClaim',
    );

    // Fee-on-transfer payout: recipient receives less, but the claim is
    // settled exactly once and no liability lingers.
    const second = ethers.parseEther('100');
    await escrow.connect(alice).deposit(second);
    await token.setFeeBps(200);
    await escrow.connect(alice).initiatePayout(bob.address, second);
    expect(await escrow.claimable(bob.address)).to.equal(0);
    expect(await escrow.totalClaimable()).to.equal(0);
  });

  it('refuses deposits during a shortfall until it is funded', async function () {
    const { escrow, token, alice, bob } = await deployFixture();
    const amount = ethers.parseEther('100');
    await escrow.connect(alice).deposit(amount);
    await token.burnFrom(await escrow.getAddress(), 1n);

    expect(await escrow.shortfall()).to.equal(1n);
    await expect(escrow.connect(bob).deposit(amount))
      .to.be.revertedWithCustomError(escrow, 'Shortfall')
      .withArgs(amount - 1n, amount);

    await token.mint(await escrow.getAddress(), 1n);
    await escrow.connect(bob).deposit(amount);
    expect(await escrow.shortfall()).to.equal(0n);
  });

  it('property: liabilities stay backed across deposit/payout/block/redirect sequences', async function () {
    const { escrow, token, alice, bob, carol, alternate } = await deployFixture();
    const users = [alice, bob, carol];
    const expectedClaimable = new Map<string, bigint>();

    for (let step = 0; step < 30; step++) {
      const user = users[step % users.length];
      await token.setFeeBps(BigInt(step % 3) * 10n);

      if (step % 4 === 0) {
        await token.setTransfersEnabled(true);
        await token.setBlacklisted(user.address, false);
        await escrow.connect(user).deposit(ethers.parseEther('20') + BigInt(step));
      } else if (step % 4 === 1) {
        const available = await escrow.escrowed(user.address);
        if (available > 0n) {
          await token.setBlacklisted(user.address, step % 8 === 1);
          await escrow.connect(user).initiatePayout(user.address, available / 2n);
          const claim = await escrow.claimable(user.address);
          expectedClaimable.set(user.address, claim);
        }
      } else if (step % 4 === 2) {
        await token.setBlacklisted(user.address, true);
      } else {
        await token.setBlacklisted(user.address, false);
        const claim = await escrow.claimable(user.address);
        if (claim > 0n) {
          await escrow.connect(user).claim(alternate.address);
          expectedClaimable.set(user.address, 0n);
        }
      }

      for (const account of users) {
        expect(await escrow.claimable(account.address)).to.equal(
          expectedClaimable.get(account.address) ?? 0n,
        );
      }
      const [, liabilities, , healthy] = await escrow.reconcile();
      expect(healthy).to.equal(true);
      expect(liabilities).to.equal(
        (await escrow.totalEscrowed()) + (await escrow.totalClaimable()),
      );
    }
  });
});
