import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

async function deployFixture() {
  const [admin, alice, bob, carol] = await ethers.getSigners();

  const Token = await ethers.getContractFactory('MockConditionalToken');
  const token = await Token.deploy();
  await token.waitForDeployment();

  const Escrow = await ethers.getContractFactory('NonTransferableRecovery');
  const escrow = await Escrow.deploy(
    await token.getAddress(),
    admin.address,
  );
  await escrow.waitForDeployment();

  for (const account of [alice, bob, carol]) {
    await token.mint(account.address, ethers.parseEther('10000'));
    await token.connect(account).approve(await escrow.getAddress(), ethers.MaxUint256);
  }

  return { escrow, token, admin, alice, bob, carol };
}

describe('NonTransferableRecovery', function () {
  it('credits the amount actually received for fee-on-transfer tokens', async function () {
    const { escrow, token, alice } = await deployFixture();
    await token.setFeeBps(100); // 1%

    const requested = ethers.parseEther('1000');
    await expect(escrow.connect(alice).deposit(requested))
      .to.emit(escrow, 'Deposited')
      .withArgs(alice.address, requested, ethers.parseEther('990'));

    expect(await escrow.escrowed(alice.address)).to.equal(ethers.parseEther('990'));
    expect(await escrow.totalCredited()).to.equal(ethers.parseEther('990'));
    const [balance, liabilities, surplus, healthy] = await escrow.reconcile();
    expect(balance).to.equal(liabilities);
    expect(surplus).to.equal(0);
    expect(healthy).to.equal(true);
  });

  it('keeps principal and accounting intact when the token becomes non-transferable', async function () {
    const { escrow, token, alice, bob } = await deployFixture();
    const amount = ethers.parseEther('500');
    await escrow.connect(alice).deposit(amount);

    await token.setTransfersEnabled(false);

    await expect(escrow.connect(alice).release(bob.address, amount)).to.be
      .revertedWithCustomError(escrow, 'TokenTransferFailed');
    expect(await escrow.escrowed(alice.address)).to.equal(amount);
    expect(await escrow.totalEscrowed()).to.equal(amount);

    // Recovery is explicit: the admin marks the token distressed, which blocks
    // releases but never grants access to principal.
    await escrow.setDistressed(true);
    await expect(escrow.connect(alice).release(bob.address, amount)).to.be
      .revertedWithCustomError(escrow, 'TokenDistressed');
    await expect(escrow.connect(alice).refund(amount)).to.be.revertedWithCustomError(
      escrow,
      'TokenTransferFailed',
    );

    // Once the token recovers, refund and release paths work again.
    await escrow.setDistressed(false);
    await token.setTransfersEnabled(true);
    await expect(escrow.connect(alice).refund(amount))
      .to.emit(escrow, 'Refunded')
      .withArgs(alice.address, amount);
    expect(await escrow.escrowed(alice.address)).to.equal(0);
    expect(await escrow.totalRefunded()).to.equal(amount);
  });

  it('never lets rescue touch assets backing user claims', async function () {
    const { escrow, token, admin, alice, carol } = await deployFixture();
    const amount = ethers.parseEther('1000');
    await escrow.connect(alice).deposit(amount);

    // Surplus is zero, so even a dust rescue of the escrow token must fail.
    await expect(
      escrow.connect(admin).rescueSurplus(await token.getAddress(), admin.address, 1n),
    ).to.be.revertedWithCustomError(escrow, 'RescueExceedsSurplus');

    // Genuine surplus (e.g. a fee refund) is recoverable.
    await token.connect(carol).transfer(await escrow.getAddress(), ethers.parseEther('5'));
    await escrow
      .connect(admin)
      .rescueSurplus(await token.getAddress(), admin.address, ethers.parseEther('5'));
    expect(await token.balanceOf(await escrow.getAddress())).to.equal(amount);

    // Unrelated assets are rescued in full.
    const Other = await ethers.getContractFactory('MockConditionalToken');
    const other = await Other.deploy();
    await other.waitForDeployment();
    await other.mint(await escrow.getAddress(), ethers.parseEther('2'));
    await escrow
      .connect(admin)
      .rescueSurplus(await other.getAddress(), carol.address, ethers.parseEther('2'));
    expect(await other.balanceOf(carol.address)).to.equal(ethers.parseEther('2'));
  });

  it('prevents duplicate execution and excess release', async function () {
    const { escrow, token, alice, bob } = await deployFixture();
    const amount = ethers.parseEther('100');
    await escrow.connect(alice).deposit(amount);

    await escrow.connect(alice).release(bob.address, amount);
    await expect(escrow.connect(alice).release(bob.address, amount)).to.be
      .revertedWithCustomError(escrow, 'InsufficientEscrow');
    expect(await token.balanceOf(bob.address)).to.equal(
      ethers.parseEther('10000') + amount,
    );
    expect(await escrow.totalReleased()).to.equal(amount);
  });

  it('handles zero, dust and maximum values', async function () {
    const { escrow, token, alice } = await deployFixture();
    await expect(escrow.connect(alice).deposit(0)).to.be.revertedWithCustomError(
      escrow,
      'ZeroAmount',
    );

    await token.setFeeBps(100);
    // 1 wei with a 1% fee rounds the fee down to zero: full credit.
    await escrow.connect(alice).deposit(1n);
    expect(await escrow.escrowed(alice.address)).to.equal(1n);

    const huge = 2n ** 200n;
    await token.mint(alice.address, huge);
    await escrow.connect(alice).deposit(huge);
    expect(await escrow.escrowed(alice.address)).to.equal(1n + huge - huge / 100n);
  });

  it('reconciles external balance loss instead of silently overstating solvency', async function () {
    const { escrow, token, alice } = await deployFixture();
    const amount = ethers.parseEther('1000');
    await escrow.connect(alice).deposit(amount);

    // Simulate a non-standard token burning escrowed balances out from under us.
    await token.burnFrom(await escrow.getAddress(), ethers.parseEther('100'));
    const [balance, liabilities, surplus, healthy] = await escrow.reconcile();
    expect(balance).to.equal(amount - ethers.parseEther('100'));
    expect(liabilities).to.equal(amount);
    expect(surplus).to.equal(0);
    expect(healthy).to.equal(false);
  });

  it('property: escrow liabilities always equal the sum of user balances', async function () {
    const { escrow, token, alice, bob, carol } = await deployFixture();
    const users = [alice, bob, carol];

    for (let step = 0; step < 40; step++) {
      const user = users[step % users.length];
      const action = step % 5;

      if (action === 0) {
        await token.setFeeBps(BigInt(step * 7) % 100n);
        await escrow.connect(user).deposit(ethers.parseEther('10') + BigInt(step));
      } else if (action === 1) {
        await token.setTransfersEnabled(true);
        const available = await escrow.escrowed(user.address);
        if (available > 0n) {
          await escrow.connect(user).release(users[(step + 1) % users.length].address, available / 2n);
        }
      } else if (action === 2) {
        await token.setTransfersEnabled(step % 10 !== 2);
        const available = await escrow.escrowed(user.address);
        if (available > 0n) {
          try {
            await escrow.connect(user).refund(available / 3n);
          } catch (error: any) {
            expect(error.message).to.contain('TokenTransferFailed');
          }
        }
        await token.setTransfersEnabled(true);
      } else if (action === 3) {
        await token.setFeeBps(0);
        const available = await escrow.escrowed(user.address);
        if (available > 0n) {
          await escrow.connect(user).release(user.address, available);
        }
      } else {
        // External dust top-up must never become a user liability.
        await token.connect(alice).transfer(await escrow.getAddress(), 123n);
      }

      let sum = 0n;
      for (const account of users) sum += await escrow.escrowed(account.address);
      expect(await escrow.totalEscrowed()).to.equal(sum);
      const [balance, liabilities, , healthy] = await escrow.reconcile();
      expect(healthy).to.equal(true);
      expect(balance).to.be.greaterThanOrEqual(liabilities);
    }
  });
});
