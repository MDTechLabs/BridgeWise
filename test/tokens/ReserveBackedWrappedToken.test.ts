import { expect } from "chai";
import hre from "hardhat";

describe("ReserveBackedWrappedToken", () => {
  let ethers: any;

  before(async () => {
    const connection = await hre.network.create();
    ethers = connection.ethers;
  });

  async function deploy() {
    const [admin, vault, user] = await ethers.getSigners();
    const factory = await ethers.getContractFactory("ReserveBackedWrappedToken");
    const token = await factory.deploy(
      "Bridged USDC",
      "bwUSDC",
      vault.address,
      admin.address,
      ethers.id("erc20:usdc"),
      1n,
      "0x0000000000000000000000000000000000000001",
      false,
      18,
    );
    return { token, admin, vault, user };
  }

  const txHash = "0x" + "ab".repeat(32);

  it("mints only what a finalized deposit locked", async () => {
    const { token, vault, user } = await deploy();
    await expect(token.recordFinalizedDeposit(txHash, 0n, 100n, 1_000n, 1_063n))
      .to.be.revertedWithCustomError(token, "DepositNotFinalized");

    await token.recordFinalizedDeposit(txHash, 0n, 100n, 1_000n, 1_064n);
    await expect(token.connect(vault).mint(user.address, 100n))
      .to.be.revertedWithCustomError(token, "DirectMintDisabled");

    const id = await token.depositIdOf(txHash, 0n);
    await token.connect(vault).mintForDeposit(id, user.address);
    expect(await token.balanceOf(user.address)).to.equal(100n);

    await token.connect(user).approve(vault.address, 40n);
    await token.connect(vault).burnFrom(user.address, 40n);
    expect(await token.reconcile()).to.deep.equal([60n, 0n, 60n, true]);
  });

  it("counts and mints a repeated proof once", async () => {
    const { token, vault, user } = await deploy();
    await token.recordFinalizedDeposit(txHash, 1n, 100n, 1_000n, 1_064n);
    const id = await token.depositIdOf(txHash, 1n);
    await expect(token.recordFinalizedDeposit(txHash, 1n, 100n, 1_000n, 2_000n))
      .to.be.revertedWithCustomError(token, "DepositAlreadyRecorded")
      .withArgs(id);

    await token.connect(vault).mintForDeposit(id, user.address);
    await expect(token.connect(vault).mintForDeposit(id, user.address))
      .to.be.revertedWithCustomError(token, "NothingToMint");
    await expect(token.recordFinalizedDeposit(txHash, 1n, 100n, 1_000n, 2_000n))
      .to.be.revertedWithCustomError(token, "DepositAlreadyRecorded");
    expect(await token.totalSupply()).to.equal(100n);
  });
});
