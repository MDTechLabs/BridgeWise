import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

const DELAY = 2 * 24 * 60 * 60;

async function deployFixture() {
  const [admin, user, outsider] = await ethers.getSigners();
  const Token = await ethers.getContractFactory('MockAllowlistToken');
  const token = await Token.deploy();
  await token.waitForDeployment();

  const Timelock = await ethers.getContractFactory('AssetAllowlistTimelock');
  const timelock = await Timelock.deploy(
    await token.getAddress(),
    admin.address,
    DELAY,
  );
  await timelock.waitForDeployment();

  await token.mint(user.address, ethers.parseEther('1000'));
  await token.connect(user).approve(await timelock.getAddress(), ethers.MaxUint256);

  return { timelock, token, admin, user, outsider };
}

async function increaseTime(seconds: number) {
  await ethers.provider.send('evm_increaseTime', [seconds]);
  await ethers.provider.send('evm_mine', []);
}

describe('AssetAllowlistTimelock', function () {
  it('cannot execute before the delay has elapsed', async function () {
    const { timelock, token, admin } = await deployFixture();
    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), true);
    await expect(timelock.executeAllowlistChange(1)).to.be.revertedWithCustomError(
      timelock,
      'ChangeNotReady',
    );
    expect(await timelock.isBridgeable(await token.getAddress())).to.equal(false);
  });

  it('executes after the delay and enables locking', async function () {
    const { timelock, token, admin, user } = await deployFixture();
    await expect(
      timelock.connect(admin).scheduleAllowlistChange(await token.getAddress(), true),
    ).to.emit(timelock, 'ChangeScheduled');

    await increaseTime(DELAY);
    await expect(timelock.executeAllowlistChange(1))
      .to.emit(timelock, 'ChangeExecuted')
      .withArgs(1, await token.getAddress(), true);

    expect(await timelock.isBridgeable(await token.getAddress())).to.equal(true);
    await expect(timelock.connect(user).lockAsset(ethers.parseEther('100'))).to.emit(
      timelock,
      'Locked',
    );
  });

  it('enforces admin-only scheduling and cancellation', async function () {
    const { timelock, token, outsider } = await deployFixture();
    await expect(
      timelock.connect(outsider).scheduleAllowlistChange(await token.getAddress(), true),
    ).to.be.revertedWithCustomError(timelock, 'NotAdmin');
    await expect(
      timelock.connect(outsider).cancelAllowlistChange(1),
    ).to.be.revertedWithCustomError(timelock, 'NotAdmin');
  });

  it('prevents overwriting a pending change to bypass the delay', async function () {
    const { timelock, token, admin } = await deployFixture();
    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), true);
    await expect(
      timelock.connect(admin).scheduleAllowlistChange(await token.getAddress(), false),
    ).to.be.revertedWithCustomError(timelock, 'ChangeAlreadyPending');

    await timelock.connect(admin).cancelAllowlistChange(1);
    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), true);
    await expect(timelock.executeAllowlistChange(2)).to.be.revertedWithCustomError(
      timelock,
      'ChangeNotReady',
    );
  });

  it('rejects duplicate execution and unknown changes', async function () {
    const { timelock, token, admin } = await deployFixture();
    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), true);
    await increaseTime(DELAY);
    await timelock.executeAllowlistChange(1);
    await expect(timelock.executeAllowlistChange(1)).to.be.revertedWithCustomError(
      timelock,
      'ChangeAlreadyFinalized',
    );
    await expect(timelock.executeAllowlistChange(99)).to.be.revertedWithCustomError(
      timelock,
      'UnknownChange',
    );
  });

  it('de-listing blocks new locks but never moves existing backing', async function () {
    const { timelock, token, admin, user } = await deployFixture();
    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), true);
    await increaseTime(DELAY);
    await timelock.executeAllowlistChange(1);
    await timelock.connect(user).lockAsset(ethers.parseEther('100'));

    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), false);
    await increaseTime(DELAY);
    await timelock.executeAllowlistChange(2);

    await expect(
      timelock.connect(user).lockAsset(ethers.parseEther('1')),
    ).to.be.revertedWithCustomError(timelock, 'AssetNotBridgeable');
    expect(await timelock.locked(user.address)).to.equal(ethers.parseEther('100'));
    expect(await timelock.totalLocked()).to.equal(ethers.parseEther('100'));

    await timelock.connect(user).releaseAsset(ethers.parseEther('40'));
    expect(await timelock.locked(user.address)).to.equal(ethers.parseEther('60'));
  });

  it('has no admin rescue for locked user backing', async function () {
    const { timelock, token, admin, user } = await deployFixture();
    await timelock
      .connect(admin)
      .scheduleAllowlistChange(await token.getAddress(), true);
    await increaseTime(DELAY);
    await timelock.executeAllowlistChange(1);
    await timelock.connect(user).lockAsset(ethers.parseEther('50'));

    // The only release path is the owner's; the admin has no withdrawal API.
    await expect(
      timelock.connect(admin).releaseAsset(ethers.parseEther('1')),
    ).to.be.revertedWithCustomError(timelock, 'InsufficientLocked');
  });
});
