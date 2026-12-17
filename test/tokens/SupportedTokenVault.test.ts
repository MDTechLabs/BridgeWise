import { expect } from "chai";
import hre from "hardhat";

describe("SupportedTokenVault", () => {
  let ethers: any;

  const Behavior = { Unsupported: 0, Standard: 1, FeeOnTransfer: 2, Rebasing: 3 };

  before(async () => {
    const connection = await hre.network.create();
    ethers = connection.ethers;
  });

  async function deploy(feeBps = 0n) {
    const [owner, user] = await ethers.getSigners();
    const vault = await (await ethers.getContractFactory("SupportedTokenVault")).deploy(owner.address);
    const token = await (await ethers.getContractFactory("FeeOnTransferToken")).deploy(feeBps);
    await token.transfer(user.address, 1_000n);
    await token.connect(user).approve(await vault.getAddress(), ethers.MaxUint256);
    return { vault, token, owner, user, tokenAddress: await token.getAddress() };
  }

  it("rejects unreviewed and rebasing tokens", async () => {
    const { vault, tokenAddress, user } = await deploy();

    await expect(vault.connect(user).deposit(tokenAddress, 100n)).to.be.revertedWithCustomError(
      vault,
      "UnsupportedToken",
    );
    await vault.setTokenBehavior(tokenAddress, Behavior.Rebasing);
    await expect(vault.connect(user).deposit(tokenAddress, 100n)).to.be.revertedWithCustomError(
      vault,
      "UnsupportedToken",
    );
  });

  it("rejects a standard token that delivers less than requested", async () => {
    const { vault, tokenAddress, user } = await deploy(500n);
    await vault.setTokenBehavior(tokenAddress, Behavior.Standard);

    await expect(vault.connect(user).deposit(tokenAddress, 1_000n)).to.be.revertedWithCustomError(
      vault,
      "UnexpectedTransferAmount",
    );
  });

  it("credits the received amount for a fee-on-transfer token", async () => {
    const { vault, tokenAddress, user } = await deploy(500n);
    await vault.setTokenBehavior(tokenAddress, Behavior.FeeOnTransfer);
    await vault.connect(user).deposit(tokenAddress, 1_000n);

    expect(await vault.deposits(tokenAddress, user.address)).to.equal(950n);
    expect(await vault.liabilities(tokenAddress)).to.equal(950n);
  });

  it("handles dust, zero and a repeated withdrawal", async () => {
    const { vault, tokenAddress, user } = await deploy();
    await vault.setTokenBehavior(tokenAddress, Behavior.Standard);

    await expect(vault.connect(user).deposit(tokenAddress, 0n)).to.be.revertedWithCustomError(vault, "ZeroAmount");
    await vault.connect(user).deposit(tokenAddress, 1n);
    await vault.connect(user).withdraw(tokenAddress, 1n);
    await expect(vault.connect(user).withdraw(tokenAddress, 1n)).to.be.revertedWithCustomError(
      vault,
      "InsufficientDeposit",
    );
  });

  it("lets the admin sweep only what nobody is owed", async () => {
    const { vault, token, tokenAddress, owner, user } = await deploy();
    await vault.setTokenBehavior(tokenAddress, Behavior.Standard);
    await vault.connect(user).deposit(tokenAddress, 400n);

    await expect(vault.sweepSurplus(tokenAddress, owner.address)).to.be.revertedWithCustomError(vault, "ZeroAmount");
    await token.transfer(await vault.getAddress(), 25n);
    await vault.sweepSurplus(tokenAddress, owner.address);

    expect(await token.balanceOf(await vault.getAddress())).to.equal(400n);
    await expect(vault.connect(user).sweepSurplus(tokenAddress, user.address)).to.be.revertedWithCustomError(
      vault,
      "OwnableUnauthorizedAccount",
    );
  });

  it("freezes a token whose balance drops below its claims", async () => {
    const { vault, owner } = await deploy();
    const rebasing = await (await ethers.getContractFactory("RebasingToken")).deploy();
    const address = await rebasing.getAddress();
    await rebasing.approve(await vault.getAddress(), ethers.MaxUint256);
    // Deliberately misclassified, to show what the solvency check catches.
    await vault.setTokenBehavior(address, Behavior.Standard);
    await vault.deposit(address, 1_000n);
    await rebasing.rebase(50n, 100n);

    expect(await vault.shortfall(address)).to.equal(500n);
    await expect(vault.withdraw(address, 1n)).to.be.revertedWithCustomError(vault, "Shortfall");
    await expect(vault.deposit(address, 1n)).to.be.revertedWithCustomError(vault, "Shortfall");
    await expect(vault.sweepSurplus(address, owner.address)).to.be.revertedWithCustomError(vault, "Shortfall");

    await rebasing.rebase(100n, 100n);
    expect(await vault.shortfall(address)).to.equal(0n);
  });
});
