import {
  ExactReceivedAmountLedger,
  ExactAccountingError,
  SimulatedTokenRuntime,
  TokenRuntime,
  TokenSpec,
  createDeterministicRandom,
} from './exact-received-amount-ledger';

const VAULT = 'vault:USDC';

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ExactAccountingError);
    expect((error as ExactAccountingError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ExactAccountingError with code ${code}`);
}

/** Runtime that silently delivers nothing (100% burn tax / malicious token). */
class ZeroDeliveryRuntime implements TokenRuntime {
  balanceOf(): bigint {
    return 0n;
  }
  transfer(): { received: bigint; fee: bigint } {
    return { received: 0n, fee: 0n };
  }
}

/** Runtime whose reported delta does not match the physical balance change. */
class LyingRuntime implements TokenRuntime {
  private balance = 0n;
  balanceOf(): bigint {
    return this.balance;
  }
  transfer(_from: string, _to: string, amount: bigint): { received: bigint; fee: bigint } {
    // Claims the full amount was received but only moves half of it.
    this.balance += amount / 2n;
    return { received: amount, fee: 0n };
  }
}

function standardLedger(
  decimals = 6,
  options: { payoutMode?: 'pass-through' | 'gross-up' } = {},
): { ledger: ExactReceivedAmountLedger; runtime: SimulatedTokenRuntime } {
  const runtime = new SimulatedTokenRuntime(0, { alice: 10_000_000n, bob: 10_000_000n });
  const ledger = new ExactReceivedAmountLedger(options);
  ledger.registerToken(
    { symbol: 'USDC', decimals, semantics: 'standard' },
    runtime,
  );
  return { ledger, runtime };
}

function fotLedger(
  feeBps = 200,
  options: { payoutMode?: 'pass-through' | 'gross-up' } = {},
): { ledger: ExactReceivedAmountLedger; runtime: SimulatedTokenRuntime } {
  const runtime = new SimulatedTokenRuntime(feeBps, { alice: 10_000_000n, bob: 10_000_000n });
  const ledger = new ExactReceivedAmountLedger(options);
  ledger.registerToken(
    { symbol: 'FOT', decimals: 6, semantics: 'fee-on-transfer', transferFeeBps: feeBps },
    runtime,
  );
  return { ledger, runtime };
}

describe('#1631 exact received-amount accounting', () => {
  describe('deposit accounting', () => {
    it('credits the measured balance delta for a standard token', () => {
      const { ledger } = standardLedger();
      const result = ledger.deposit({
        messageId: 'm-1',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000_000n,
      });

      expect(result.received).toBe(1_000_000n);
      expect(result.credited).toBe(1_000_000n);
      expect(ledger.getPrincipal('alice', 'USDC')).toBe(1_000_000n);

      const state = ledger.getState('USDC');
      expect(state.held).toBe(1_000_000n);
      expect(state.liabilities).toBe(1_000_000n);
      expect(state.depositFeeLoss).toBe(0n);
    });

    it('credits only the net amount received from a fee-on-transfer token', () => {
      const { ledger, runtime } = fotLedger(200);
      const result = ledger.deposit({
        messageId: 'm-fot',
        account: 'alice',
        token: 'FOT',
        nominalAmount: 1_000_000n,
      });

      // 2% transfer fee => 980_000 actually received.
      expect(result.received).toBe(980_000n);
      expect(result.transferFee).toBe(20_000n);
      expect(result.credited).toBe(980_000n);
      expect(runtime.balanceOf(VAULT.replace('USDC', 'FOT'))).toBe(980_000n);

      const state = ledger.getState('FOT');
      expect(state.held).toBe(980_000n);
      expect(state.liabilities).toBe(980_000n);
      expect(state.grossDeposits).toBe(1_000_000n);
      expect(state.depositFeeLoss).toBe(20_000n);
    });

    it('deducts an explicit protocol fee from the received amount', () => {
      const { ledger } = fotLedger(200);
      const result = ledger.deposit({
        messageId: 'm-fee',
        account: 'alice',
        token: 'FOT',
        nominalAmount: 1_000_000n,
        protocolFee: 10_000n,
      });

      expect(result.received).toBe(980_000n);
      expect(result.credited).toBe(970_000n);
      const state = ledger.getState('FOT');
      expect(state.liabilities).toBe(970_000n);
      expect(state.fees).toBe(10_000n);
      expect(state.held).toBe(980_000n);
    });

    it('rejects a token that delivers nothing (100% burn tax)', () => {
      const ledger = new ExactReceivedAmountLedger();
      ledger.registerToken(
        { symbol: 'BURN', decimals: 18, semantics: 'burn-on-transfer', transferFeeBps: 9_999 },
        new ZeroDeliveryRuntime(),
      );

      expectCode(
        () =>
          ledger.deposit({
            messageId: 'm-burn',
            account: 'alice',
            token: 'BURN',
            nominalAmount: 1_000n,
          }),
        'zero-received',
      );

      expect(ledger.getState('BURN').held).toBe(0n);
      expect(ledger.getPrincipal('alice', 'BURN')).toBe(0n);
    });

    it('rejects a runtime whose reported delta is not the physical delta', () => {
      const ledger = new ExactReceivedAmountLedger();
      ledger.registerToken(
        { symbol: 'LIAR', decimals: 18, semantics: 'non-standard' },
        new LyingRuntime(),
      );

      expectCode(
        () =>
          ledger.deposit({
            messageId: 'm-liar',
            account: 'alice',
            token: 'LIAR',
            nominalAmount: 1_000n,
          }),
        'zero-received',
      );
      expect(ledger.getState('LIAR').held).toBe(0n);
    });

    it('rejects dust below the configured minimum', () => {
      const runtime = new SimulatedTokenRuntime(0, { alice: 10_000n });
      const ledger = new ExactReceivedAmountLedger();
      ledger.registerToken(
        { symbol: 'DUST', decimals: 18, semantics: 'standard', minDepositRaw: 100n },
        runtime,
      );

      expectCode(
        () =>
          ledger.deposit({
            messageId: 'm-dust',
            account: 'alice',
            token: 'DUST',
            nominalAmount: 99n,
          }),
        'dust-amount',
      );
      // Exactly at the dust boundary is accepted.
      expect(
        ledger.deposit({
          messageId: 'm-dust-ok',
          account: 'alice',
          token: 'DUST',
          nominalAmount: 100n,
        }).received,
      ).toBe(100n);
    });

    it('enforces the maximum deposit bound without overflow', () => {
      const max = (1n << 200n) - 1n;
      const runtime = new SimulatedTokenRuntime(0, { alice: 1n << 255n });
      const ledger = new ExactReceivedAmountLedger();
      ledger.registerToken(
        { symbol: 'MAX', decimals: 18, semantics: 'standard', maxDepositRaw: max },
        runtime,
      );

      expectCode(
        () =>
          ledger.deposit({
            messageId: 'm-max-over',
            account: 'alice',
            token: 'MAX',
            nominalAmount: max + 1n,
          }),
        'amount-too-large',
      );

      const result = ledger.deposit({
        messageId: 'm-max',
        account: 'alice',
        token: 'MAX',
        nominalAmount: max,
      });
      expect(result.credited).toBe(max);
    });

    it('rejects zero amounts and invalid decimal metadata', () => {
      const { ledger } = standardLedger();
      expectCode(
        () =>
          ledger.deposit({
            messageId: 'm-zero',
            account: 'alice',
            token: 'USDC',
            nominalAmount: 0n,
          }),
        'zero-amount',
      );

      const bad = new ExactReceivedAmountLedger();
      expectCode(
        () =>
          bad.registerToken(
            { symbol: 'BAD', decimals: 78, semantics: 'standard' },
            new SimulatedTokenRuntime(),
          ),
        'decimal-mismatch',
      );
    });

    it('rejects duplicate message IDs without mutating state', () => {
      const { ledger } = standardLedger();
      ledger.deposit({
        messageId: 'm-dup',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 500n,
      });
      const before = ledger.getState('USDC');

      expectCode(
        () =>
          ledger.deposit({
            messageId: 'm-dup',
            account: 'alice',
            token: 'USDC',
            nominalAmount: 500n,
          }),
        'duplicate-message',
      );

      expect(ledger.getState('USDC')).toEqual(before);
      expect(ledger.getPrincipal('alice', 'USDC')).toBe(500n);
    });
  });

  describe('release, refund and fee accounting', () => {
    it('passes the outbound fee to the user and records the exact amount received', () => {
      const { ledger } = fotLedger(200);
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'FOT',
        nominalAmount: 1_000_000n,
      });

      const payout = ledger.release({
        messageId: 'm-rel',
        account: 'alice',
        token: 'FOT',
        amount: 400_000n,
      });

      // 2% outbound fee on the gross 400_000 claim.
      expect(payout.grossPaid).toBe(400_000n);
      expect(payout.receivedByUser).toBe(392_000n);
      expect(payout.payoutFeeLoss).toBe(8_000n);

      const state = ledger.getState('FOT');
      expect(state.held).toBe(580_000n);
      expect(state.liabilities).toBe(580_000n);
      expect(state.releasedNet).toBe(392_000n);
      expect(state.payoutFeeLoss).toBe(8_000n);
      expect(ledger.getPrincipal('alice', 'FOT')).toBe(580_000n);
    });

    it('grosses up payouts in gross-up mode so the user receives the full claim', () => {
      const { ledger } = fotLedger(200, { payoutMode: 'gross-up' });
      // Build a protocol fee buffer to subsidise the outbound transfer fee.
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'FOT',
        nominalAmount: 1_000_000n,
        protocolFee: 50_000n,
      });

      const payout = ledger.release({
        messageId: 'm-rel',
        account: 'alice',
        token: 'FOT',
        amount: 930_000n,
      });

      expect(payout.receivedByUser).toBe(930_000n);
      expect(payout.grossPaid).toBe(948_979n);
      expect(payout.payoutFeeLoss).toBe(18_979n);

      const state = ledger.getState('FOT');
      expect(state.liabilities).toBe(0n);
      expect(state.fees).toBe(31_021n);
      expect(state.held).toBe(31_021n);
      expect(state.releasedNet).toBe(930_000n);
      ledger.assertInvariants('FOT');
    });

    it('fails closed in gross-up mode when the fee buffer is insufficient', () => {
      const { ledger } = fotLedger(200, { payoutMode: 'gross-up' });
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'FOT',
        nominalAmount: 1_000_000n,
      });

      expectCode(
        () =>
          ledger.release({
            messageId: 'm-rel',
            account: 'alice',
            token: 'FOT',
            amount: 980_000n,
          }),
        'insufficient-payout-buffer',
      );
      expect(ledger.getPrincipal('alice', 'FOT')).toBe(980_000n);
    });

    it('refunds the full outstanding principal exactly once', () => {
      const { ledger } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 750n,
      });

      const refund = ledger.refund({
        messageId: 'm-refund',
        account: 'alice',
        token: 'USDC',
      });
      expect(refund.receivedByUser).toBe(750n);
      expect(ledger.getPrincipal('alice', 'USDC')).toBe(0n);

      expectCode(
        () =>
          ledger.refund({
            messageId: 'm-refund',
            account: 'alice',
            token: 'USDC',
          }),
        'duplicate-message',
      );
    });

    it('rejects releasing more than the user principal', () => {
      const { ledger } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 100n,
      });

      expectCode(
        () =>
          ledger.release({
            messageId: 'm-rel',
            account: 'alice',
            token: 'USDC',
            amount: 101n,
          }),
        'insufficient-principal',
      );
    });

    it('withdraws only collected fees, never principal', () => {
      const { ledger } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000n,
        protocolFee: 25n,
      });

      expectCode(() => ledger.withdrawFees('USDC', 'treasury', 26n), 'insufficient-fees');
      expect(ledger.withdrawFees('USDC', 'treasury', 25n)).toBe(25n);
      expect(ledger.getState('USDC').fees).toBe(0n);
      expect(ledger.getState('USDC').liabilities).toBe(975n);
    });
  });

  describe('administrative and exceptional paths', () => {
    it('never lets a rescue withdraw assets backing user claims or fees', () => {
      const { ledger } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000n,
        protocolFee: 100n,
      });

      expect(ledger.getState('USDC').surplus).toBe(0n);
      expectCode(() => ledger.emergencyRescue('USDC', 'attacker', 1n), 'insufficient-surplus');
    });

    it('allows rescuing only genuine unencumbered surplus', () => {
      const { ledger, runtime } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000n,
      });
      // Simulate a donation / rounding surplus appearing in the vault.
      runtime.mint(VAULT, 50n);

      const reconciliation = ledger.reconcile('USDC');
      expect(reconciliation.status).toBe('SURPLUS');
      expect(reconciliation.drift).toBe(50n);

      // Before corroboration, the ledger does not silently absorb the drift.
      expectCode(() => ledger.emergencyRescue('USDC', 'treasury', 1n), 'insufficient-surplus');

      expect(ledger.sweepSurplus('USDC')).toBe(50n);
      expectCode(() => ledger.emergencyRescue('USDC', 'treasury', 51n), 'insufficient-surplus');
      expect(ledger.emergencyRescue('USDC', 'treasury', 50n)).toBe(50n);
      // User principal is untouched.
      expect(ledger.getPrincipal('alice', 'USDC')).toBe(1_000n);
      expect(ledger.getState('USDC').held).toBe(1_000n);
    });

    it('cannot burn supply backing outstanding claims', () => {
      const { ledger } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000n,
      });

      expectCode(() => ledger.burn('USDC', 1n), 'insufficient-surplus');
      expect(ledger.getPrincipal('alice', 'USDC')).toBe(1_000n);
    });

    it('burns only unencumbered surplus', () => {
      const { ledger, runtime } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000n,
      });
      runtime.mint(VAULT, 10n);
      expect(ledger.sweepSurplus('USDC')).toBe(10n);

      expectCode(() => ledger.burn('USDC', 11n), 'insufficient-surplus');
      expect(ledger.burn('USDC', 10n)).toBe(10n);
      expect(ledger.getPrincipal('alice', 'USDC')).toBe(1_000n);
      expect(ledger.getState('USDC').held).toBe(1_000n);
    });

    it('detects a physical shortfall without rewriting liabilities', () => {
      const { ledger, runtime } = standardLedger();
      ledger.deposit({
        messageId: 'm-dep',
        account: 'alice',
        token: 'USDC',
        nominalAmount: 1_000n,
      });
      runtime.burn(VAULT, 100n);

      const result = ledger.reconcile('USDC');
      expect(result.status).toBe('SHORTFALL');
      expect(result.drift).toBe(-100n);
      expect(result.action).toBe('FREEZE_AND_INVESTIGATE');
      expect(ledger.getState('USDC').liabilities).toBe(1_000n);
    });
  });

  describe('property / invariant sequences', () => {
    it('holds every invariant across randomized deposit/release/refund sequences', () => {
      const random = createDeterministicRandom(0xb4_039);
      const { ledger } = fotLedger(150);
      const accounts = ['alice', 'bob'];

      for (let step = 0; step < 300; step += 1) {
        const account = accounts[Math.floor(random() * accounts.length)];
        const roll = random();
        try {
          if (roll < 0.55) {
            ledger.deposit({
              messageId: `m-${step}`,
              account,
              token: 'FOT',
              nominalAmount: BigInt(1 + Math.floor(random() * 10_000)),
              protocolFee: BigInt(Math.floor(random() * 50)),
            });
          } else if (roll < 0.85) {
            const principal = ledger.getPrincipal(account, 'FOT');
            if (principal > 0n) {
              const amount = (principal * BigInt(1 + Math.floor(random() * 100))) / 100n;
              ledger.release({
                messageId: `m-${step}`,
                account,
                token: 'FOT',
                amount: amount > 0n ? amount : 1n,
              });
            }
          } else {
            ledger.refund({ messageId: `m-${step}`, account, token: 'FOT' });
          }
        } catch (error) {
          if (!(error instanceof ExactAccountingError)) throw error;
        }
        ledger.assertInvariants('FOT');
        const state = ledger.getState('FOT');
        expect(state.held).toBeGreaterThanOrEqual(state.liabilities);
      }
    });

    it('keeps conservation exact through interleaved mint/burn/fee/recovery paths', () => {
      const { ledger, runtime } = standardLedger();
      ledger.deposit({ messageId: 'd1', account: 'alice', token: 'USDC', nominalAmount: 1_000n, protocolFee: 50n });
      ledger.deposit({ messageId: 'd2', account: 'bob', token: 'USDC', nominalAmount: 2_000n });
      ledger.release({ messageId: 'r1', account: 'alice', token: 'USDC', amount: 400n });
      ledger.refund({ messageId: 'f1', account: 'bob', token: 'USDC' });
      ledger.withdrawFees('USDC', 'treasury', 25n);

      // A physical donation is surfaced as drift, never silently absorbed.
      runtime.mint(VAULT, 7n);
      const result = ledger.reconcile('USDC');
      expect(result.status).toBe('SURPLUS');
      expect(result.drift).toBe(7n);

      ledger.assertInvariants('USDC');
      const state = ledger.getState('USDC');
      expect(state.held).toBe(575n);
      expect(state.liabilities).toBe(550n);
      expect(state.fees).toBe(25n);
      expect(state.surplus).toBe(0n);
      expect(state.feesWithdrawn).toBe(25n);
    });
  });
});
