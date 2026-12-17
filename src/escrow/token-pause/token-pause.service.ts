/**
 * Token pause behavior that preserves refund access (#1645).
 *
 * A pause is a safety control for new risk-taking operations (deposits,
 * releases, mints, burns). It must NEVER remove a user's ability to recover
 * principal that the protocol already holds. Refund/claim paths are therefore
 * unconditionally exempt from pause scopes.
 *
 * The executable model is paired with
 * `docs/TOKEN_PAUSE_REFUND_ACCESS.md`.
 */

export type TokenOperation = 'deposit' | 'release' | 'mint' | 'burn' | 'refund';

/** Operations that an authorized role may pause. Refund is intentionally absent. */
export type PausableTokenOperation = Exclude<TokenOperation, 'refund'>;

export const PAUSABLE_TOKEN_OPERATIONS: readonly PausableTokenOperation[] = [
  'deposit',
  'release',
  'mint',
  'burn',
];

export type PauseErrorCode =
  | 'unauthorized'
  | 'unknown-token'
  | 'invalid-scope'
  | 'cannot-pause-refund'
  | 'token-paused'
  | 'invalid-amount'
  | 'insufficient-balance'
  | 'insufficient-principal'
  | 'insufficient-fees'
  | 'duplicate-message'
  | 'insolvent';

export class TokenPauseError extends Error {
  constructor(
    public readonly code: PauseErrorCode,
    message: string,
  ) {
    super(`[${code}] ${message}`);
    this.name = 'TokenPauseError';
  }
}

export interface TokenPauseActor {
  id: string;
  role: 'admin' | 'guardian' | 'operator' | 'user';
}

export interface TokenPauseRecord {
  /** Token symbol, or `*` for a global pause. */
  token: string;
  scopes: PausableTokenOperation[];
  pausedAt: number;
  pausedBy: string;
  reason?: string;
}

export interface PauseAuditEvent {
  action: 'pause' | 'resume';
  token: string;
  scopes: PausableTokenOperation[];
  actor: string;
  timestamp: number;
  reason?: string;
}

export interface TokenPauseControllerOptions {
  clock?: () => number;
}

/**
 * Append-only audit-friendly pause registry. Only admin and guardian roles may
 * mutate pause state; operators may read it and execute non-paused work.
 */
export class TokenPauseController {
  private readonly clock: () => number;
  private readonly tokenPauses = new Map<string, TokenPauseRecord>();
  private globalPause: TokenPauseRecord | null = null;
  private readonly auditLog: PauseAuditEvent[] = [];

  constructor(options: TokenPauseControllerOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
  }

  pauseToken(
    token: string,
    scopes: readonly TokenOperation[],
    actor: TokenPauseActor,
    reason?: string,
  ): TokenPauseRecord {
    this.requirePauser(actor);
    const key = this.normalizeToken(token);
    const validScopes = this.validateScopes(scopes);
    const now = this.clock();
    const existing = this.tokenPauses.get(key);
    const merged = existing
      ? Array.from(new Set([...existing.scopes, ...validScopes]))
      : validScopes;

    const record: TokenPauseRecord = {
      token: key,
      scopes: merged,
      pausedAt: existing?.pausedAt ?? now,
      pausedBy: existing?.pausedBy ?? actor.id,
      reason: reason ?? existing?.reason,
    };
    this.tokenPauses.set(key, record);
    this.auditLog.push({
      action: 'pause',
      token: key,
      scopes: validScopes,
      actor: actor.id,
      timestamp: now,
      reason,
    });
    return { ...record, scopes: [...record.scopes] };
  }

  resumeToken(
    token: string,
    scopes: readonly PausableTokenOperation[] | undefined,
    actor: TokenPauseActor,
  ): boolean {
    this.requirePauser(actor);
    const key = this.normalizeToken(token);
    const existing = this.tokenPauses.get(key);
    if (!existing) return false;

    const now = this.clock();
    const remove = scopes ? this.validateScopes(scopes) : existing.scopes;
    const remaining = existing.scopes.filter(
      (scope) => !remove.includes(scope),
    );

    this.auditLog.push({
      action: 'resume',
      token: key,
      scopes: remove,
      actor: actor.id,
      timestamp: now,
    });

    if (remaining.length === 0) {
      this.tokenPauses.delete(key);
    } else {
      this.tokenPauses.set(key, { ...existing, scopes: remaining });
    }
    return true;
  }

  pauseAll(
    scopes: readonly TokenOperation[],
    actor: TokenPauseActor,
    reason?: string,
  ): TokenPauseRecord {
    this.requirePauser(actor);
    const validScopes = this.validateScopes(scopes);
    const now = this.clock();
    const merged = this.globalPause
      ? Array.from(new Set([...this.globalPause.scopes, ...validScopes]))
      : validScopes;
    this.globalPause = {
      token: '*',
      scopes: merged,
      pausedAt: this.globalPause?.pausedAt ?? now,
      pausedBy: this.globalPause?.pausedBy ?? actor.id,
      reason: reason ?? this.globalPause?.reason,
    };
    this.auditLog.push({
      action: 'pause',
      token: '*',
      scopes: validScopes,
      actor: actor.id,
      timestamp: now,
      reason,
    });
    return { ...this.globalPause, scopes: [...merged] };
  }

  resumeAll(
    scopes: readonly PausableTokenOperation[] | undefined,
    actor: TokenPauseActor,
  ): boolean {
    this.requirePauser(actor);
    if (!this.globalPause) return false;
    const now = this.clock();
    const remove = scopes
      ? this.validateScopes(scopes)
      : this.globalPause.scopes;
    const remaining = this.globalPause.scopes.filter(
      (scope) => !remove.includes(scope),
    );
    this.auditLog.push({
      action: 'resume',
      token: '*',
      scopes: remove,
      actor: actor.id,
      timestamp: now,
    });
    if (remaining.length === 0) {
      this.globalPause = null;
    } else {
      this.globalPause = { ...this.globalPause, scopes: remaining };
    }
    return true;
  }

  /**
   * Refunds are never paused. Every other operation is paused when either the
   * token scope or the global scope contains it.
   */
  isPaused(token: string, operation: TokenOperation): boolean {
    if (operation === 'refund') return false;
    const key = this.normalizeToken(token);
    if (this.globalPause?.scopes.includes(operation)) return true;
    return this.tokenPauses.get(key)?.scopes.includes(operation) ?? false;
  }

  assertAllowed(token: string, operation: TokenOperation): void {
    if (this.isPaused(token, operation)) {
      throw new TokenPauseError(
        'token-paused',
        `operation "${operation}" is paused for token ${this.normalizeToken(token)}`,
      );
    }
  }

  getTokenPause(token: string): TokenPauseRecord | undefined {
    const record = this.tokenPauses.get(this.normalizeToken(token));
    return record ? { ...record, scopes: [...record.scopes] } : undefined;
  }

  getGlobalPause(): TokenPauseRecord | undefined {
    return this.globalPause
      ? { ...this.globalPause, scopes: [...this.globalPause.scopes] }
      : undefined;
  }

  getAuditLog(): PauseAuditEvent[] {
    return this.auditLog.map((event) => ({
      ...event,
      scopes: [...event.scopes],
    }));
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  private requirePauser(actor: TokenPauseActor): void {
    if (!actor || (actor.role !== 'admin' && actor.role !== 'guardian')) {
      throw new TokenPauseError(
        'unauthorized',
        'only admin or guardian roles may pause or resume tokens',
      );
    }
  }

  private validateScopes(
    scopes: readonly TokenOperation[],
  ): PausableTokenOperation[] {
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new TokenPauseError(
        'invalid-scope',
        'at least one pause scope is required',
      );
    }
    const result: PausableTokenOperation[] = [];
    for (const scope of scopes) {
      if (scope === 'refund') {
        throw new TokenPauseError(
          'cannot-pause-refund',
          'refund access can never be paused',
        );
      }
      if (
        !PAUSABLE_TOKEN_OPERATIONS.includes(scope as PausableTokenOperation)
      ) {
        throw new TokenPauseError(
          'invalid-scope',
          `unknown pause scope "${scope}"`,
        );
      }
      if (!result.includes(scope as PausableTokenOperation)) {
        result.push(scope as PausableTokenOperation);
      }
    }
    return result;
  }

  private normalizeToken(token: string): string {
    const trimmed = token?.trim();
    if (!trimmed) {
      throw new TokenPauseError(
        'unknown-token',
        'token must be a non-empty symbol',
      );
    }
    return trimmed.toUpperCase();
  }
}

export interface TokenEscrowAccountState {
  held: bigint;
  liabilities: bigint;
  fees: bigint;
  burned: bigint;
}

export interface RefundableTokenEscrowOptions {
  controller: TokenPauseController;
  clock?: () => number;
}

interface RefundAuditEvent {
  action: 'refund' | 'release' | 'deposit';
  token: string;
  messageId: string;
  account: string;
  amount: bigint;
  timestamp: number;
}

/**
 * Minimal escrow ledger wired to the pause controller. Its purpose is to prove
 * that pausing a token blocks new risk while refund/claim paths stay live and
 * accounting remains exact.
 */
export class RefundableTokenEscrow {
  private readonly controller: TokenPauseController;
  private readonly clock: () => number;
  private readonly state = new Map<string, TokenEscrowAccountState>();
  private readonly principal = new Map<string, bigint>();
  private readonly balances = new Map<string, bigint>();
  private readonly consumed = new Set<string>();
  private readonly audit: RefundAuditEvent[] = [];

  constructor(options: RefundableTokenEscrowOptions) {
    this.controller = options.controller;
    this.clock = options.clock ?? (() => Date.now());
  }

  registerToken(token: string): void {
    this.state.set(this.normalizeToken(token), {
      held: 0n,
      liabilities: 0n,
      fees: 0n,
      burned: 0n,
    });
  }

  /** Test/setup helper: credit a user's wallet balance. */
  fund(account: string, token: string, amount: bigint): void {
    if (amount <= 0n)
      throw new TokenPauseError(
        'invalid-amount',
        'fund amount must be positive',
      );
    const key = this.walletKey(account, token);
    this.balances.set(key, (this.balances.get(key) ?? 0n) + amount);
  }

  getBalance(account: string, token: string): bigint {
    return this.balances.get(this.walletKey(account, token)) ?? 0n;
  }

  getState(token: string): TokenEscrowAccountState {
    const state = this.requireToken(token);
    return { ...state };
  }

  getPrincipal(account: string, token: string): bigint {
    return this.principal.get(this.principalKey(account, token)) ?? 0n;
  }

  deposit(
    messageId: string,
    account: string,
    token: string,
    amount: bigint,
    protocolFee = 0n,
  ): void {
    const key = this.normalizeToken(token);
    const state = this.requireToken(key);
    this.controller.assertAllowed(key, 'deposit');
    this.validateAmount(amount);
    if (protocolFee < 0n || protocolFee > amount) {
      throw new TokenPauseError(
        'invalid-amount',
        'protocol fee exceeds deposit',
      );
    }
    this.assertUnconsumed(messageId);
    this.moveToVault(key, account, amount);
    state.held += amount;
    state.liabilities += amount - protocolFee;
    state.fees += protocolFee;
    this.addPrincipal(account, key, amount - protocolFee);
    this.consumed.add(messageId);
    this.assertSolvent(key);
    this.audit.push({
      action: 'deposit',
      token: key,
      messageId,
      account,
      amount,
      timestamp: this.clock(),
    });
  }

  release(
    messageId: string,
    account: string,
    token: string,
    amount: bigint,
  ): void {
    const key = this.normalizeToken(token);
    const state = this.requireToken(key);
    this.controller.assertAllowed(key, 'release');
    this.validateAmount(amount);
    this.assertUnconsumed(messageId);
    this.settleOut(key, state, messageId, account, amount, 'release');
  }

  /**
   * Refund the full outstanding principal. Refunds are always allowed, even
   * when deposit/release/mint/burn are paused globally or per token.
   */
  refund(messageId: string, account: string, token: string): void {
    const key = this.normalizeToken(token);
    const state = this.requireToken(key);
    // No pause check by construction: refund is not a pausable operation.
    this.assertUnconsumed(messageId);
    const amount = this.getPrincipal(account, key);
    if (amount <= 0n) {
      throw new TokenPauseError(
        'insufficient-principal',
        'no principal available to refund',
      );
    }
    this.settleOut(key, state, messageId, account, amount, 'refund');
  }

  mint(
    messageId: string,
    account: string,
    token: string,
    amount: bigint,
  ): void {
    const key = this.normalizeToken(token);
    const state = this.requireToken(key);
    this.controller.assertAllowed(key, 'mint');
    this.validateAmount(amount);
    this.assertUnconsumed(messageId);
    state.held += amount;
    state.liabilities += amount;
    this.addPrincipal(account, key, amount);
    this.consumed.add(messageId);
    this.assertSolvent(key);
  }

  /** Burn a user's principal and the matching backing. */
  burn(
    messageId: string,
    account: string,
    token: string,
    amount: bigint,
  ): void {
    const key = this.normalizeToken(token);
    const state = this.requireToken(key);
    this.controller.assertAllowed(key, 'burn');
    this.validateAmount(amount);
    this.assertUnconsumed(messageId);
    const principal = this.getPrincipal(account, key);
    if (amount > principal) {
      throw new TokenPauseError(
        'insufficient-principal',
        'burn exceeds principal',
      );
    }
    this.subPrincipal(account, key, amount);
    state.liabilities -= amount;
    state.held -= amount;
    state.burned += amount;
    this.consumed.add(messageId);
    this.assertSolvent(key);
  }

  /** Withdraw only collected protocol fees; user liabilities are untouched. */
  withdrawFees(token: string, to: string, amount: bigint): void {
    const key = this.normalizeToken(token);
    const state = this.requireToken(key);
    this.validateAmount(amount);
    if (amount > state.fees) {
      throw new TokenPauseError(
        'insufficient-fees',
        'withdrawal exceeds collected fees',
      );
    }
    if (state.held - amount < state.liabilities) {
      throw new TokenPauseError(
        'insolvent',
        'fee withdrawal would break solvency',
      );
    }
    state.held -= amount;
    state.fees -= amount;
    const wallet = this.walletKey(to, key);
    this.balances.set(wallet, (this.balances.get(wallet) ?? 0n) + amount);
    this.assertSolvent(key);
  }

  getAuditLog(): RefundAuditEvent[] {
    return this.audit.map((event) => ({ ...event }));
  }

  // ─── Internals ─────────────────────────────────────────────────────────

  private settleOut(
    token: string,
    state: TokenEscrowAccountState,
    messageId: string,
    account: string,
    amount: bigint,
    kind: 'release' | 'refund',
  ): void {
    const principal = this.getPrincipal(account, token);
    if (amount > principal) {
      throw new TokenPauseError(
        'insufficient-principal',
        `${kind} amount exceeds principal`,
      );
    }
    if (
      amount > state.held ||
      state.held - amount < state.liabilities - amount
    ) {
      throw new TokenPauseError('insolvent', 'payout would break solvency');
    }
    this.subPrincipal(account, token, amount);
    state.liabilities -= amount;
    state.held -= amount;
    this.consumed.add(messageId);
    const wallet = this.walletKey(account, token);
    this.balances.set(wallet, (this.balances.get(wallet) ?? 0n) + amount);
    this.assertSolvent(token);
    this.audit.push({
      action: kind,
      token,
      messageId,
      account,
      amount,
      timestamp: this.clock(),
    });
  }

  private moveToVault(token: string, account: string, amount: bigint): void {
    const wallet = this.walletKey(account, token);
    const balance = this.balances.get(wallet) ?? 0n;
    if (balance < amount) {
      throw new TokenPauseError(
        'insufficient-balance',
        'deposit exceeds wallet balance',
      );
    }
    this.balances.set(wallet, balance - amount);
  }

  private assertSolvent(token: string): void {
    const state = this.requireToken(token);
    if (state.held < state.liabilities) {
      throw new TokenPauseError(
        'insolvent',
        'held balance is below user liabilities',
      );
    }
    if (state.held !== state.liabilities + state.fees) {
      throw new TokenPauseError(
        'insolvent',
        'held balance does not equal liabilities plus fees',
      );
    }
    let sum = 0n;
    const prefix = `${token}:`;
    for (const [key, value] of this.principal) {
      if (key.startsWith(prefix)) sum += value;
    }
    if (sum !== state.liabilities) {
      throw new TokenPauseError(
        'insolvent',
        'principal sum does not equal liabilities',
      );
    }
  }

  private assertUnconsumed(messageId: string): void {
    const key = messageId?.trim();
    if (!key)
      throw new TokenPauseError(
        'invalid-amount',
        'messageId must be non-empty',
      );
    if (this.consumed.has(key)) {
      throw new TokenPauseError(
        'duplicate-message',
        `message ${key} was already processed`,
      );
    }
  }

  private validateAmount(amount: bigint): void {
    if (amount <= 0n) {
      throw new TokenPauseError('invalid-amount', 'amount must be positive');
    }
  }

  private requireToken(token: string): TokenEscrowAccountState {
    const key = this.normalizeToken(token);
    const state = this.state.get(key);
    if (!state) {
      throw new TokenPauseError(
        'unknown-token',
        `token ${key} is not registered`,
      );
    }
    return state;
  }

  private normalizeToken(token: string): string {
    return token.trim().toUpperCase();
  }

  private principalKey(account: string, token: string): string {
    return `${this.normalizeToken(token)}:${account}`;
  }

  private walletKey(account: string, token: string): string {
    return `${this.normalizeToken(token)}:${account}`;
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
