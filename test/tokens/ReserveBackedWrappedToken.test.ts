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

  it("never mints above the recorded reserve", async () => {
    const { token, vault, user } = await deploy();
    await token.addReserve(100n);
    await token.connect(vault).mint(user.address, 100n);
    await expect(token.connect(vault).mint(user.address, 1n))
      .to.be.revertedWithCustomError(token, "ReserveExceeded")
      .withArgs(101n, 100n);

    await token.connect(user).approve(vault.address, 40n);
    await token.connect(vault).burnFrom(user.address, 40n);
    expect(await token.reconcile()).to.deep.equal([60n, 60n, true]);
  });
});
