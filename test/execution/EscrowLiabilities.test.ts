import { expect } from "chai";
import hre from "hardhat";

describe("Escrow liabilities and available liquidity", () => {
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

  it("keeps liabilities equal to unpaid claims plus obligations through mixed sequences", async () => {
    const { escrow, token, tokenAddress, escrowAddress, recipient, other } = await deploy();
    const open: { key: string; amount: bigint }[] = [];
    let obligations = 0n;
    let seed = 7;
    const next = (limit: number) => (seed = (seed * 48271) % 2147483647) % limit;

    for (let step = 0; step < 60; step++) {
      const action = next(5);
      const amount = BigInt(1 + next(500));
      const [, , available] = await escrow.liquidityPosition(tokenAddress);
      if (action === 0) {
        const key = id(`step-${step}`);
        await escrow.escrowTokens(key, recipient.address, tokenAddress, amount);
        open.push({ key, amount });
      } else if (action === 1 && open.length) {
        await escrow.connect(recipient).claimEscrowedTokens(open.shift()!.key);
      } else if (action === 2) {
        await token.mint(escrowAddress, amount);
      } else if (action === 3 && available > 0n) {
        await escrow.reserveObligations(tokenAddress, available);
        obligations += available;
      } else if (action === 4 && available > 0n) {
        await escrow.emergencyWithdraw(tokenAddress, other.address, available);
      }
      const [held, liabilities, , shortfall] = await escrow.liquidityPosition(tokenAddress);
      expect(liabilities).to.equal(open.reduce((sum, entry) => sum + entry.amount, obligations));
      expect(held >= liabilities).to.equal(true);
      expect(shortfall).to.equal(0n);
    }
  });

  it("refuses to reserve liquidity that is not there", async () => {
    const { escrow, tokenAddress } = await deploy();
    await expect(escrow.reserveObligations(tokenAddress, 1n))
      .to.be.revertedWithCustomError(escrow, "InsufficientLiquidity");
  });

  it("rejects a fee-on-transfer token instead of recording an unbacked claim", async () => {
    const { escrow, escrowAddress, owner, recipient } = await deploy();
    const fee = await (await ethers.getContractFactory("FeeOnTransferEscrowToken")).deploy();
    await fee.mint(owner.address, 100n);
    await fee.approve(escrowAddress, 100n);
    await expect(escrow.escrowTokens(id("fee"), recipient.address, await fee.getAddress(), 100n))
      .to.be.revertedWithCustomError(escrow, "UnsupportedToken");
    expect(await escrow.totalEntitlements(await fee.getAddress())).to.equal(0n);
  });
});
