/**
 * Executable reference model for exact received-amount accounting (#1631).
 *
 * BridgeWise MUST credit the amount a token actually delivered, never the
 * nominal amount requested by the caller. Fee-on-transfer (FoT), burn-on-
 * transfer, rebasing and otherwise non-standard tokens can all make
 * `balanceAfter - balanceBefore` smaller than the requested transfer amount.
 *
 * This model is the executable form of
 * `docs/EXACT_RECEIVED_AMOUNT_ACCOUNTING.md`. It is intentionally dependency
 * free so it can run in CI and in local audits without a chain.
 *
 * Accounting equation (per token):
 *
 *   grossDeposits + surplusSwept
 *     = held + releasedNet + refundedNet + burned + feesWithdrawn
 *       + surplusRescued + depositFeeLoss + payoutFeeLoss
 *
 *   held = liabilities + fees + surplus
 *
 * `payoutFeeLoss` is the transfer fee burned by the token when the vault pays
 * a claim out. In `gross-up` payout mode it is funded only from `fees` and
 * `surplus`; a payout is rejected when that buffer is insufficient, so the
 * vault can never become insolvent by paying a claim.
 */

/** Token semantics the ledger knows how to account for. */
export type TokenSemantics =
  | 'standard'
  | 'fee-on-transfer'
  | 'burn-on-transfer'
  | 'rebasing'
  | 'non-standard';

/** Static token description. */
export interface TokenSpec {
  symbol: string;
  /** Decimals used by the token's smallest unit. */
  decimals: number;
  semantics: TokenSemantics;
  /**
   * Transfer fee in basis points. Applied on every transfer (inbound and
   * outbound) by the simulated runtime. Must be < 10_000 for outbound
   * gross-up to be possible.
   */
  transferFeeBps?: number;
  /** Smallest raw deposit accepted. Guards against dust griefing. */
  minDepositRaw?: bigint;
  /** Largest raw deposit accepted. Guards against overflow-style griefing. */
  maxDepositRaw?: bigint;
}

/** Minimal token runtime used by the ledger to measure real balance deltas. */
export interface TokenRuntime {
  balanceOf(owner: string): bigint;
  /** Moves `amount` from `from` to `to` and returns what `to` actually received. */
  transfer(
    from: string,
    to: string,
    amount: bigint,
  ): { received: bigint; fee: bigint };
}

export type LedgerErrorCode =
  | 'unknown-token'
  | 'duplicate-message'
  | 'unknown-message'
  | 'zero-amount'
  | 'dust-amount'
  | 'amount-too-large'
  | 'zero-received'
  | 'fee-exceeds-received'
  | 'insufficient-principal'
  | 'insufficient-liquidity'
  | 'insufficient-payout-buffer'
  | 'insufficient-fees'
  | 'insufficient-surplus'
  | 'decimal-mismatch'
  | 'reconciliation-shortfall'
  | 'unauthorized';

export class ExactAccountingError extends Error {
  constructor(
    public readonly code: LedgerErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'ExactAccountingError';
  }
}

export interface TokenLedgerState {
  symbol: string;
  decimals: number;
  semantics: TokenSemantics;
  /** Physical units the ledger believes it holds. */
  held: bigint;
  /** Outstanding user principal (net of deposit fees). */
  liabilities: bigint;
  /** Protocol fees collected but not withdrawn. */
  fees: bigint;
  /** Unallocated dust / surplus that is not owed to anyone. */
  surplus: bigint;
  /** Nominal amounts debited from depositors. */
  grossDeposits: bigint;
  /** Net amounts actually received by the vault. */
  netDeposits: bigint;
  /** Net amounts delivered to users on release. */
  releasedNet: bigint;
  /** Net amounts returned to users on refund. */
  refundedNet: bigint;
  /** Tokens destroyed through an explicit burn path. */
  burned: bigint;
  /** Protocol fees withdrawn to a treasury address. */
  feesWithdrawn: bigint;
  /** Unencumbered surplus rescued through the emergency path. */
  surplusRescued: bigint;
  /** Positive physical drift corroborated and absorbed into surplus. */
  surplusSwept: bigint;
  /** Value lost to token fees on inbound transfers. */
  depositFeeLoss: bigint;
  /** Value lost to token fees when paying out claims. */
  payoutFeeLoss: bigint;
}

export interface DepositParams {
  messageId: string;
  account: string;
  token: string;
  /** Nominal amount the depositor was debited. */
  nominalAmount: bigint;
  /** Explicit protocol fee, deducted from the amount actually received. */
  protocolFee?: bigint;
}

export interface ReleaseParams {
  messageId: string;
  account: string;
  token: string;
  /** Net amount the user must receive. */
  amount: bigint;
}

export interface DepositResult {
  messageId: string;
  nominalAmount: bigint;
  received: bigint;
  protocolFee: bigint;
  credited: bigint;
  transferFee: bigint;
}

export interface PayoutResult {
  messageId: string;
  grossPaid: bigint;
  receivedByUser: bigint;
  payoutFeeLoss: bigint;
}

export interface ReconciliationResult {
  token: string;
  trackedHeld: bigint;
  physicalBalance: bigint;
  liabilities: bigint;
  fees: bigint;
  surplus: bigint;
  drift: bigint;
  status: 'BALANCED' | 'SURPLUS' | 'SHORTFALL';
  /** Safe operator action. Never mutates user liabilities. */
  action: 'NONE' | 'SWEEP_SURPLUS' | 'FREEZE_AND_INVESTIGATE';
}

/** Deterministic PRNG used by property tests and the reference simulator. */
export function createDeterministicRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/**
 * In-memory token runtime with configurable transfer fees. Useful for tests,
 * fuzzing and the reconciliation procedure walkthrough.
 */
export class SimulatedTokenRuntime implements TokenRuntime {
  private readonly balances = new Map<string, bigint>();
  private readonly feeBps: bigint;

  constructor(feeBps = 0, initialBalances: Record<string, bigint> = {}) {
    if (feeBps < 0 || feeBps >= 10_000) {
      throw new RangeError('feeBps must be in [0, 10_000)');
    }
    this.feeBps = BigInt(feeBps);
    for (const [owner, balance] of Object.entries(initialBalances)) {
      this.balances.set(owner, balance);
    }
  }

  balanceOf(owner: string): bigint {
    return this.balances.get(owner) ?? 0n;
  }

  mint(owner: string, amount: bigint): void {
    if (amount <= 0n) throw new RangeError('mint amount must be positive');
    this.balances.set(owner, this.balanceOf(owner) + amount);
  }

  burn(owner: string, amount: bigint): void {
    const balance = this.balanceOf(owner);
    if (balance < amount) throw new RangeError('burn exceeds balance');
    this.balances.set(owner, balance - amount);
  }

  transfer(
    from: string,
    to: string,
    amount: bigint,
  ): { received: bigint; fee: bigint } {
    if (amount <= 0n) throw new RangeError('transfer amount must be positive');
    const balance = this.balanceOf(from);
    if (balance < amount) throw new RangeError('transfer exceeds balance');
    const fee = (amount * this.feeBps) / 10_000n;
    const received = amount - fee;
    this.balances.set(from, balance - amount);
    this.balances.set(to, this.balanceOf(to) + received);
    return { received, fee };
  }
}

export class ExactReceivedAmountLedger {
  private readonly tokens = new Map<string, TokenSpec>();
  private readonly runtimes = new Map<string, TokenRuntime>();
  private readonly states = new Map<string, TokenLedgerState>();
  private readonly principal = new Map<string, bigint>();
  private readonly processed = new Set<string>();
  private readonly payoutMode: 'pass-through' | 'gross-up';

  constructor(options: { payoutMode?: 'pass-through' | 'gross-up' } = {}) {
    this.payoutMode = options.payoutMode ?? 'pass-through';
  }

  /** Register a token and its runtime. Throws on duplicate registration. */
  registerToken(spec: TokenSpec, runtime: TokenRuntime): void {
    if (!spec.symbol?.trim()) {
      throw new ExactAccountingError(
        'unknown-token',
        'token symbol must be non-empty',
      );
    }
    if (
      !Number.isInteger(spec.decimals) ||
      spec.decimals < 0 ||
      spec.decimals > 77
    ) {
      throw new ExactAccountingError(
        'decimal-mismatch',
        `token ${spec.symbol} has invalid decimals ${spec.decimals}`,
      );
    }
    if (
      spec.semantics === 'fee-on-transfer' ||
      spec.semantics === 'burn-on-transfer'
    ) {
      const bps = spec.transferFeeBps ?? 0;
      if (!Number.isInteger(bps) || bps < 0 || bps >= 10_000) {
        throw new ExactAccountingError(
          'decimal-mismatch',
          `token ${spec.symbol} has invalid transferFeeBps ${bps}`,
        );
      }
    }
    const key = spec.symbol.toUpperCase();
    if (this.tokens.has(key)) {
      throw new ExactAccountingError(
        'unknown-token',
        `token ${spec.symbol} already registered`,
      );
    }
    this.tokens.set(key, { ...spec, symbol: key });
    this.runtimes.set(key, runtime);
    this.states.set(key, {
      symbol: key,
      decimals: spec.decimals,
      semantics: spec.semantics,
      held: 0n,
      liabilities: 0n,
      fees: 0n,
      surplus: 0n,
      grossDeposits: 0n,
      netDeposits: 0n,
      releasedNet: 0n,
      refundedNet: 0n,
      burned: 0n,
      feesWithdrawn: 0n,
      surplusRescued: 0n,
      surplusSwept: 0n,
      depositFeeLoss: 0n,
      payoutFeeLoss: 0n,
    });
  }

  getState(token: string): TokenLedgerState {
    const spec = this.requireToken(token);
    return { ...this.states.get(spec.symbol) };
  }

  /** Outstanding principal for a user. */
  getPrincipal(account: string, token: string): bigint {
    this.requireToken(token);
    return this.principal.get(this.principalKey(account, token)) ?? 0n;
  }

  /**
   * Deposit tokens and credit exactly what the vault received.
   *
   * - Measures `balanceAfter - balanceBefore` instead of trusting `nominalAmount`.
   * - Rejects zero/sub-minimum deltas, including 100% burn/fee tokens.
   * - Deducts an explicit protocol fee from the received amount.
   * - Rejects duplicate message IDs so retries cannot double-credit.
   */
  deposit(params: DepositParams): DepositResult {
    const spec = this.requireToken(params.token);
    const state = this.states.get(spec.symbol);
    const runtime = this.runtimes.get(spec.symbol);
    const messageId = this.requireMessageId(params.messageId);
    const account = this.requireAccount(params.account);

    if (params.nominalAmount <= 0n) {
      throw new ExactAccountingError(
        'zero-amount',
        'deposit amount must be positive',
      );
    }
    if (
      spec.minDepositRaw !== undefined &&
      params.nominalAmount < spec.minDepositRaw
    ) {
      throw new ExactAccountingError(
        'dust-amount',
        `deposit ${params.nominalAmount} is below minimum ${spec.minDepositRaw}`,
      );
    }
    if (
      spec.maxDepositRaw !== undefined &&
      params.nominalAmount > spec.maxDepositRaw
    ) {
      throw new ExactAccountingError(
        'amount-too-large',
        `deposit ${params.nominalAmount} exceeds maximum ${spec.maxDepositRaw}`,
      );
    }
    if (this.processed.has(messageId)) {
      throw new ExactAccountingError(
        'duplicate-message',
        `message ${messageId} has already been processed`,
      );
    }

    const before = runtime.balanceOf(this.vaultAccount(spec.symbol));
    const { received, fee } = runtime.transfer(
      account,
      this.vaultAccount(spec.symbol),
      params.nominalAmount,
    );
    const after = runtime.balanceOf(this.vaultAccount(spec.symbol));
    const measured = after - before;

    if (measured <= 0n) {
      throw new ExactAccountingError(
        'zero-received',
        `deposit of ${params.nominalAmount} delivered no tokens to the vault`,
      );
    }
    if (measured !== received) {
      throw new ExactAccountingError(
        'zero-received',
        `runtime reported ${received} but balance delta is ${measured}`,
      );
    }

    const protocolFee = params.protocolFee ?? 0n;
    if (protocolFee < 0n) {
      throw new ExactAccountingError(
        'fee-exceeds-received',
        'protocol fee must be non-negative',
      );
    }
    if (protocolFee > measured) {
      throw new ExactAccountingError(
        'fee-exceeds-received',
        `protocol fee ${protocolFee} exceeds received amount ${measured}`,
      );
    }

    const credited = measured - protocolFee;
    state.held += measured;
    state.liabilities += credited;
    state.fees += protocolFee;
    state.grossDeposits += params.nominalAmount;
    state.netDeposits += measured;
    state.depositFeeLoss += params.nominalAmount - measured;
    this.addPrincipal(account, spec.symbol, credited);
    this.processed.add(messageId);

    this.assertInvariants(spec.symbol);

    return {
      messageId,
      nominalAmount: params.nominalAmount,
      received: measured,
      protocolFee,
      credited,
      transferFee: fee,
    };
  }

  /**
   * Release a net claim. The vault grosses up the transfer so the user
   * receives exactly `amount`, and pays the token's outbound fee from the
   * protocol fee/surplus buffer. Fails closed when the buffer is insufficient.
   */
  release(params: ReleaseParams): PayoutResult {
    return this.payout(params, 'release');
  }

  /** Refund a claim in full. Refunds use the same exact-amount path as releases. */
  refund(params: Omit<ReleaseParams, 'amount'>): PayoutResult {
    const token = this.requireToken(params.token);
    const amount = this.getPrincipal(params.account, token.symbol);
    return this.payout({ ...params, token: token.symbol, amount }, 'refund');
  }

  /**
   * Burn unencumbered supply. Backing user claims can never be burned.
   */
  burn(token: string, amount: bigint): bigint {
    const spec = this.requireToken(token);
    const state = this.states.get(spec.symbol);
    if (amount <= 0n) {
      throw new ExactAccountingError(
        'zero-amount',
        'burn amount must be positive',
      );
    }
    if (amount > state.surplus) {
      throw new ExactAccountingError(
        'insufficient-surplus',
        `burn ${amount} would erase liabilities/fees (held ${state.held}, protected ${state.liabilities + state.fees})`,
      );
    }
    const runtime = this.runtimes.get(spec.symbol);
    runtime.burn(this.vaultAccount(spec.symbol), amount);
    state.held -= amount;
    state.surplus -= amount;
    state.burned += amount;
    this.assertInvariants(spec.symbol);
    return amount;
  }

  /** Withdraw collected protocol fees. Never touches user principal. */
  withdrawFees(token: string, to: string, amount: bigint): bigint {
    const spec = this.requireToken(token);
    const state = this.states.get(spec.symbol);
    this.requireAccount(to);
    if (amount <= 0n) {
      throw new ExactAccountingError(
        'zero-amount',
        'fee withdrawal must be positive',
      );
    }
    if (amount > state.fees) {
      throw new ExactAccountingError(
        'insufficient-fees',
        `withdrawal ${amount} exceeds collected fees ${state.fees}`,
      );
    }
    if (state.held - amount < state.liabilities) {
      throw new ExactAccountingError(
        'insufficient-liquidity',
        'fee withdrawal would make the vault insolvent',
      );
    }
    const runtime = this.runtimes.get(spec.symbol);
    runtime.transfer(this.vaultAccount(spec.symbol), to, amount);
    state.held -= amount;
    state.fees -= amount;
    state.feesWithdrawn += amount;
    this.assertInvariants(spec.symbol);
    return amount;
  }

  /**
   * Emergency rescue. Only unencumbered surplus (held - liabilities - fees)
   * can ever leave the vault, so no administrative path can withdraw assets
   * backing outstanding user claims or collected fees.
   */
  emergencyRescue(token: string, to: string, amount: bigint): bigint {
    const spec = this.requireToken(token);
    const state = this.states.get(spec.symbol);
    this.requireAccount(to);
    if (amount <= 0n) {
      throw new ExactAccountingError(
        'zero-amount',
        'rescue amount must be positive',
      );
    }
    const surplus = state.surplus;
    if (amount > surplus) {
      throw new ExactAccountingError(
        'insufficient-surplus',
        `rescue ${amount} exceeds unencumbered surplus ${surplus}`,
      );
    }
    const runtime = this.runtimes.get(spec.symbol);
    runtime.transfer(this.vaultAccount(spec.symbol), to, amount);
    state.held -= amount;
    state.surplus -= amount;
    state.surplusRescued += amount;
    this.assertInvariants(spec.symbol);
    return amount;
  }

  /**
   * Reconciliation procedure. Compares tracked held against a fresh physical
   * balance. A shortfall never rewrites liabilities; it freezes the token and
   * requires an incident review.
   */
  reconcile(token: string): ReconciliationResult {
    const spec = this.requireToken(token);
    const state = this.states.get(spec.symbol);
    const runtime = this.runtimes.get(spec.symbol);
    const physical = runtime.balanceOf(this.vaultAccount(spec.symbol));
    const drift = physical - state.held;

    let status: ReconciliationResult['status'];
    let action: ReconciliationResult['action'];
    if (drift === 0n) {
      status = 'BALANCED';
      action = 'NONE';
    } else if (drift > 0n) {
      status = 'SURPLUS';
      action = 'SWEEP_SURPLUS';
    } else {
      status = 'SHORTFALL';
      action = 'FREEZE_AND_INVESTIGATE';
    }

    return {
      token: spec.symbol,
      trackedHeld: state.held,
      physicalBalance: physical,
      liabilities: state.liabilities,
      fees: state.fees,
      surplus: state.surplus,
      drift,
      status,
      action,
    };
  }

  /**
   * Absorb a positive reconciliation drift into unencumbered surplus. The
   * caller must have corroborated the physical balance. Liabilities are never
   * changed by this operation.
   */
  sweepSurplus(token: string): bigint {
    const spec = this.requireToken(token);
    const state = this.states.get(spec.symbol);
    const runtime = this.runtimes.get(spec.symbol);
    const physical = runtime.balanceOf(this.vaultAccount(spec.symbol));
    const drift = physical - state.held;
    if (drift <= 0n) return 0n;
    state.held += drift;
    state.surplus += drift;
    state.surplusSwept += drift;
    this.assertInvariants(spec.symbol);
    return drift;
  }

  /**
   * Check every invariant for a token. Throws `ExactAccountingError` on the
   * first violation. Used after every mutation and by property tests.
   */
  assertInvariants(token: string): void {
    const spec = this.requireToken(token);
    const state = this.states.get(spec.symbol);

    if (state.held < 0n || state.liabilities < 0n || state.fees < 0n) {
      throw new ExactAccountingError(
        'reconciliation-shortfall',
        'negative ledger total',
      );
    }

    // Solvency: physical backing must cover every outstanding user claim.
    if (state.held < state.liabilities) {
      throw new ExactAccountingError(
        'reconciliation-shortfall',
        `held ${state.held} is below liabilities ${state.liabilities}`,
      );
    }

    // Exact decomposition of the physical balance.
    if (state.held !== state.liabilities + state.fees + state.surplus) {
      throw new ExactAccountingError(
        'reconciliation-shortfall',
        `held ${state.held} != liabilities ${state.liabilities} + fees ${state.fees} + surplus ${state.surplus}`,
      );
    }

    // Per-account principal must sum to total liabilities.
    let principalSum = 0n;
    const prefix = `${spec.symbol}:`;
    for (const [key, value] of this.principal) {
      if (key.startsWith(prefix)) principalSum += value;
    }
    if (principalSum !== state.liabilities) {
      throw new ExactAccountingError(
        'reconciliation-shortfall',
        `principal sum ${principalSum} != liabilities ${state.liabilities}`,
      );
    }

    // Conservation equation.
    const lhs = state.grossDeposits + state.surplusSwept;
    const rhs =
      state.held +
      state.releasedNet +
      state.refundedNet +
      state.burned +
      state.feesWithdrawn +
      state.surplusRescued +
      state.depositFeeLoss +
      state.payoutFeeLoss;
    if (lhs !== rhs) {
      throw new ExactAccountingError(
        'reconciliation-shortfall',
        `conservation violated: sources ${lhs} != accounted ${rhs}`,
      );
    }
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  private payout(
    params: ReleaseParams,
    kind: 'release' | 'refund',
  ): PayoutResult {
    const spec = this.requireToken(params.token);
    const state = this.states.get(spec.symbol);
    const runtime = this.runtimes.get(spec.symbol);
    const messageId = this.requireMessageId(params.messageId);
    const account = this.requireAccount(params.account);

    if (this.processed.has(messageId)) {
      throw new ExactAccountingError(
        'duplicate-message',
        `message ${messageId} has already been processed`,
      );
    }
    if (params.amount <= 0n) {
      throw new ExactAccountingError(
        'zero-amount',
        `${kind} amount must be positive`,
      );
    }

    const available = this.getPrincipal(account, spec.symbol);
    if (params.amount > available) {
      throw new ExactAccountingError(
        'insufficient-principal',
        `${kind} ${params.amount} exceeds principal ${available}`,
      );
    }

    const feeBps = BigInt(spec.transferFeeBps ?? 0);
    const grossUp = this.payoutMode === 'gross-up';
    const gross = grossUp ? this.grossUp(params.amount, feeBps) : params.amount;
    const expectedPayoutFee = gross - params.amount;

    // The outbound token fee must be funded by collected fees/surplus, never
    // by another user's principal.
    if (grossUp) {
      const buffer = state.fees + state.surplus;
      if (expectedPayoutFee > buffer) {
        throw new ExactAccountingError(
          'insufficient-payout-buffer',
          `payout fee ${expectedPayoutFee} exceeds protocol buffer ${buffer}`,
        );
      }
    }
    if (gross > state.held) {
      throw new ExactAccountingError(
        'insufficient-liquidity',
        `payout ${gross} exceeds held ${state.held}`,
      );
    }

    const { received } = runtime.transfer(
      this.vaultAccount(spec.symbol),
      account,
      gross,
    );
    if (received <= 0n) {
      throw new ExactAccountingError(
        'zero-received',
        `payout of ${gross} delivered no tokens to the user`,
      );
    }
    if (grossUp && received !== params.amount) {
      throw new ExactAccountingError(
        'decimal-mismatch',
        `expected user to receive ${params.amount}, received ${received}`,
      );
    }

    state.held -= gross;
    state.liabilities -= params.amount;
    state.payoutFeeLoss += gross - received;
    if (grossUp) {
      // Burn the subsidised outbound fee against the protocol buffer so that
      // `held == liabilities + fees + surplus` remains exact.
      const fromFees =
        expectedPayoutFee < state.fees ? expectedPayoutFee : state.fees;
      state.fees -= fromFees;
      state.surplus -= expectedPayoutFee - fromFees;
    }
    if (kind === 'release') state.releasedNet += received;
    else state.refundedNet += received;
    this.subPrincipal(account, spec.symbol, params.amount);
    this.processed.add(messageId);

    this.assertInvariants(spec.symbol);

    return {
      messageId,
      grossPaid: gross,
      receivedByUser: received,
      payoutFeeLoss: gross - received,
    };
  }

  /**
   * Smallest gross amount whose post-fee value is at least `net`. Because the
   * fee rounds down, the minimal gross always delivers exactly `net`.
   */
  private grossUp(net: bigint, feeBps: bigint): bigint {
    if (feeBps === 0n) return net;
    if (feeBps >= 10_000n) {
      throw new ExactAccountingError(
        'decimal-mismatch',
        'cannot gross up a transfer with a 100% fee',
      );
    }
    const denominator = 10_000n - feeBps;
    let gross = (net * 10_000n + denominator - 1n) / denominator;
    while (gross > net && this.netOf(gross - 1n, feeBps) >= net) {
      gross -= 1n;
    }
    return gross;
  }

  private netOf(gross: bigint, feeBps: bigint): bigint {
    return gross - (gross * feeBps) / 10_000n;
  }

  private requireToken(token: string): TokenSpec {
    const spec = this.tokens.get(token?.toUpperCase());
    if (!spec) {
      throw new ExactAccountingError(
        'unknown-token',
        `token ${token} is not registered`,
      );
    }
    return spec;
  }

  private requireMessageId(messageId: string): string {
    const trimmed = messageId?.trim();
    if (!trimmed) {
      throw new ExactAccountingError(
        'unknown-message',
        'messageId must be non-empty',
      );
    }
    return trimmed;
  }

  private requireAccount(account: string): string {
    const trimmed = account?.trim();
    if (!trimmed) {
      throw new ExactAccountingError(
        'unauthorized',
        'account must be non-empty',
      );
    }
    return trimmed;
  }

  private vaultAccount(symbol: string): string {
    return `vault:${symbol}`;
  }

  private principalKey(account: string, token: string): string {
    return `${token.toUpperCase()}:${account}`;
  }

  private addPrincipal(account: string, token: string, amount: bigint): void {
    const key = this.principalKey(account, token);
    this.principal.set(key, (this.principal.get(key) ?? 0n) + amount);
  }

  private subPrincipal(account: string, token: string, amount: bigint): void {
    const key = this.principalKey(account, token);
    this.principal.set(key, (this.principal.get(key) ?? 0n) - amount);
  }
}
