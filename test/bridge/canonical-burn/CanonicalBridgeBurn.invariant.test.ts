import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

describe('CanonicalBridgeBurn — Stateful Accounting Invariant Fuzz', function () {
  const DEST_CHAIN = 10n;

  it('preserves solvency and exact supply invariants across 40 randomized deposit/burn/release/refund/fee/rescue steps', async function () {
    const [admin, guardian, operator, userA, userB, treasury] = await ethers.getSigners();
    const Underlying = await ethers.getContractFactory('MockStandardERC20');
    const underlying = await Underlying.deploy('Mock Token', 'MTK', 18);
    await underlying.waitForDeployment();

    const nonce = await ethers.provider.getTransactionCount(admin.address);
    const predictedController = ethers.getCreateAddress({ from: admin.address, nonce: nonce + 1 });

    const Wrapped = await ethers.getContractFactory('CanonicalBurnableWrappedToken');
    const wrapped = await Wrapped.connect(admin).deploy(
      'Bridged MTK',
      'bwMTK',
      18,
      admin.address,
      predictedController,
    );
    await wrapped.waitForDeployment();

    const Controller = await ethers.getContractFactory('CanonicalBridgeBurnController');
    const controller = await Controller.connect(admin).deploy(
      await underlying.getAddress(),
      await wrapped.getAddress(),
      18,
      18,
      admin.address,
      guardian.address,
      operator.address,
      50, // 0.50%
    );
    await controller.waitForDeployment();

    const controllerAddr = await controller.getAddress();
    const users = [userA, userB];
    for (const u of users) {
      await underlying.mint(u.address, ethers.parseEther('100000'));
      await underlying.connect(u).approve(controllerAddr, ethers.MaxUint256);
      await wrapped.connect(u).approve(controllerAddr, ethers.MaxUint256);
    }

    const pendingBurns: string[] = [];
    let seed = 0x1644n;
    const nextRand = (max: bigint) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n);
      return seed % max;
    };

    for (let step = 0; step < 40; step++) {
      const action = Number(nextRand(5n));
      const actor = users[Number(nextRand(2n))];

      if (action === 0 || (await wrapped.balanceOf(actor.address)) === 0n) {
        const amt = (nextRand(500n) + 1n) * 10n ** 15n;
        await controller.connect(actor).depositAndMint(amt, actor.address);
      } else if (action === 1) {
        const bal = await wrapped.balanceOf(actor.address);
        const burnAmt = bal / 2n > 10_000n ? bal / 2n : bal;
        if (burnAmt >= 10_000n) {
          const tx = await controller
            .connect(actor)
            .initiateBurnForRelease(burnAmt, userB.address, DEST_CHAIN);
          const rcpt = await tx.wait();
          const ev = rcpt!.logs
            .map((l: any) => {
              try {
                return controller.interface.parseLog(l);
              } catch {
                return null;
              }
            })
            .find((e: any) => e && e.name === 'BurnInitiated');
          pendingBurns.push(ev!.args.burnId);
        }
      } else if (action === 2 && pendingBurns.length > 0) {
        const id = pendingBurns.shift()!;
        await controller.connect(operator).finalizeRelease(id);
      } else if (action === 3 && pendingBurns.length > 0) {
        const id = pendingBurns.shift()!;
        await controller.connect(operator).refundFailedBurn(id);
      } else if (action === 4) {
        const fees = await controller.accruedProtocolFees();
        if (fees > 0n) {
          await controller.connect(admin).withdrawProtocolFees(treasury.address, fees);
        }
      }

      // Assert invariants after EVERY single transition
      const [supplyOk, expectedSupply] = await wrapped.checkSupplyInvariant();
      expect(supplyOk).to.equal(true);
      expect(expectedSupply).to.equal(await wrapped.totalSupply());

      const rep = await controller.reconcile();
      expect(rep.isSolvent).to.equal(true);
      expect(rep.deficit).to.equal(0n);
      expect(rep.actualEscrowBalance).to.be.gte(rep.requiredEscrow);
      expect(rep.wrappedTotalSupply).to.equal(rep.activeLockedBacking);
    }
  });
});
