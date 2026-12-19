import { expect } from "chai";
import hre from "hardhat";

describe("Zero-value escrow", () => {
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

  it("leaves every piece of accounting state untouched", async () => {
    const { escrow, tokenAddress, recipient } = await deploy();
    await escrow.escrowTokens(id("zero"), recipient.address, tokenAddress, 0n);

    const entry = await escrow.escrows(id("zero"));
    expect(entry.recipient).to.equal(ethers.ZeroAddress);
    expect(entry.token).to.equal(ethers.ZeroAddress);
    expect(await escrow.getRecipientMessages(recipient.address)).to.have.length(0);
    expect(await escrow.totalEntitlements(tokenAddress)).to.equal(0n);
    await expect(escrow.connect(recipient).claimEscrowedTokens(id("zero")))
      .to.be.revertedWithCustomError(escrow, "NothingToClaim");
  });

  it("does not use up the message ID", async () => {
    const { escrow, tokenAddress, recipient } = await deploy();
    await escrow.escrowTokens(id("later"), recipient.address, tokenAddress, 0n);
    await escrow.escrowTokens(id("later"), recipient.address, tokenAddress, 10n);
    expect(await escrow.getRecipientMessages(recipient.address)).to.have.length(1);
  });
});
