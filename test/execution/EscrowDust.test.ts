import { expect } from "chai";
import hre from "hardhat";

describe("Escrow dust policy", () => {
  let ethers: any;

  before(async () => {
    ethers = (await hre.network.create()).ethers;
  });

  async function deploy() {
    const [owner, recipient, other] = await ethers.getSigners();
    const token = await (await ethers.getContractFactory("MockERC20Escrow")).deploy("Escrow Token", "ET");
    const escrow = await (await ethers.getContractFactory("FallbackEscrow")).deploy(owner.address);
    const tokenAddress = await token.getAddress();
    const escrowAddress = await escrow.getAddress();
    await token.mint(owner.address, 1_000_000n);
    await token.approve(escrowAddress, 1_000_000n);
    return { owner, recipient, other, token, escrow, tokenAddress, escrowAddress };
  }

  const id = (label: string) => ethers.keccak256(ethers.toUtf8Bytes(label));

  it("refuses deposits below the minimum and accepts the minimum itself", async () => {
    const { escrow, token, tokenAddress, owner, recipient } = await deploy();
    await escrow.setMinimumEscrowAmount(tokenAddress, 100n);
    const before = await token.balanceOf(owner.address);
    await expect(escrow.escrowTokens(id("dust"), recipient.address, tokenAddress, 99n))
      .to.be.revertedWithCustomError(escrow, "AmountBelowMinimum");
    expect(await token.balanceOf(owner.address)).to.equal(before);
    await escrow.escrowTokens(id("exact"), recipient.address, tokenAddress, 100n);
    expect(await escrow.totalEntitlements(tokenAddress)).to.equal(100n);
  });

  it("keeps earlier entries claimable after the minimum is raised", async () => {
    const { escrow, token, tokenAddress, recipient } = await deploy();
    await escrow.escrowTokens(id("small"), recipient.address, tokenAddress, 1n);
    await escrow.setMinimumEscrowAmount(tokenAddress, 100n);
    await escrow.connect(recipient).claimEscrowedTokens(id("small"));
    expect(await token.balanceOf(recipient.address)).to.equal(1n);
  });

  it("lets only the owner set the minimum", async () => {
    const { escrow, tokenAddress, other } = await deploy();
    await expect(escrow.connect(other).setMinimumEscrowAmount(tokenAddress, 1n))
      .to.be.revertedWithCustomError(escrow, "OwnableUnauthorizedAccount");
  });
});
