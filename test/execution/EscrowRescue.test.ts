import { expect } from "chai";
import hre from "hardhat";

describe("Encumbered escrow funds", () => {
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

  it("lets only the recipient claim an escrow", async () => {
    const { escrow, token, tokenAddress, recipient, other, owner } = await deploy();
    await escrow.escrowTokens(id("claim"), recipient.address, tokenAddress, 500n);
    for (const caller of [other, owner]) {
      await expect(escrow.connect(caller).claimEscrowedTokens(id("claim")))
        .to.be.revertedWithCustomError(escrow, "NotRecipient");
    }
    await escrow.connect(recipient).claimEscrowedTokens(id("claim"));
    expect(await token.balanceOf(recipient.address)).to.equal(500n);
  });

  it("rescues only the surplus above what users are owed", async () => {
    const { escrow, token, tokenAddress, escrowAddress, recipient, other } = await deploy();
    await escrow.escrowTokens(id("owed"), recipient.address, tokenAddress, 500n);
    await token.mint(escrowAddress, 100n);
    await expect(escrow.emergencyWithdraw(tokenAddress, other.address, 101n))
      .to.be.revertedWithCustomError(escrow, "CannotBypassUserEntitlements");
    await escrow.emergencyWithdraw(tokenAddress, other.address, 100n);
    expect(await token.balanceOf(escrowAddress)).to.equal(500n);
  });

  it("does not let an outsider reserve gas escrow funds", async () => {
    const [, attacker] = await ethers.getSigners();
    const gas = await (await ethers.getContractFactory("GasEscrow")).deploy(0n);
    await attacker.sendTransaction({ to: await gas.getAddress(), value: 1_000n });
    const expiry = (await ethers.provider.getBlock("latest")).timestamp + 3600;
    await expect(gas.connect(attacker).reserveRefund(attacker.address, 1_000n, expiry))
      .to.be.revertedWith("GasEscrow: not operator");
  });
});
