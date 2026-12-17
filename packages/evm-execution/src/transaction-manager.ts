import { ethers } from 'ethers';

export interface FeeCapConfig {
  maxFeePerGasWei: bigint;       // Global absolute max fee per gas cap (e.g., 200 Gwei)
  maxPriorityFeePerGasWei: bigint; // Max priority tip cap (e.g., 5 Gwei)
  minBumpingPercentage: number;  // Min bump percentage for replacements (EIP-1559 requires >= 10%)
  maxReplacementAttempts: number; // Max replacement tries before operator escalation (e.g., 3)
}

export interface EVMTransactionPayload {
  to: string;
  data: string;
  value: bigint;
  nonce: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/**
 * Execution-time preconditions that must be revalidated immediately before
 * a transaction is broadcast. (#1659, #1666)
 */
export interface ExecutionPreconditions {
  /** Chain ID the route/quote was built for. */
  expectedChainId: number;
  /** Contract targets the route is allowed to touch (lowercased). */
  allowedTargets: string[];
  /** Minimum native balance required to cover value + gas. */
  minNativeBalanceWei?: bigint;
  /** ERC-20 allowance requirements keyed by token address (lowercased). */
  requiredAllowances?: Array<{ token: string; spender: string; amount: bigint }>;
  /** Unix ms timestamp after which the quote/route is considered stale. */
  validUntilMs: number;
  /** Unix ms timestamp when the quote was produced (freshness check). */
  quotedAtMs?: number;
  /** Maximum acceptable quote age in ms. */
  maxQuoteAgeMs?: number;
}

export interface PreconditionValidationResult {
  ok: boolean;
  reasons: string[];
}

const ERC20_ALLOWANCE_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
];

/**
 * Execution-time preconditions that must be revalidated immediately before
 * any transaction (or replacement) is submitted. (#1667, #1668)
 */
export interface QuoteExecutionPreconditions {
  /** Chain ID the quote was produced for. Must match the connected provider. */
  chainId: number;
  /** Route identity (opaque, non-secret) used for telemetry correlation. */
  routeId: string;
  /** Unix epoch milliseconds after which the quote is no longer valid. */
  expiresAtMs: number;
  /** Allowlisted contract targets the transaction is permitted to call. */
  allowedTargets: string[];
  /** Token address whose balance/allowance must be sufficient (optional for native transfers). */
  tokenAddress?: string;
  /** Minimum balance required for the sender (in token base units, or wei for native). */
  minBalance?: bigint;
  /** Spender address for allowance checks (defaults to the transaction target). */
  spender?: string;
  /** Minimum allowance required for the spender (in token base units). */
  minAllowance?: bigint;
}

export interface ExecutionDecisionTelemetry {
  routeId: string;
  chainId: number;
  target: string;
  outcome: 'approved' | 'rejected';
  reason?: string;
  quoteAgeMs?: number;
  timestampMs: number;
}

export class EVMTransactionManager {
  private replacementAttempts = new Map<number, number>(); // Nonce -> count
  private readonly telemetrySink?: (event: ExecutionDecisionTelemetry) => void;

  constructor(
    private readonly provider: ethers.JsonRpcProvider,
    private readonly wallet: ethers.Wallet,
    private readonly config: FeeCapConfig,
    telemetrySink?: (event: ExecutionDecisionTelemetry) => void
  ) {
    this.telemetrySink = telemetrySink;
  }

  /**
   * Records sanitized decision telemetry. Never includes secrets, signatures or
   * raw calldata. (#1667)
   */
  private recordDecision(event: ExecutionDecisionTelemetry): void {
    try {
      this.telemetrySink?.(event);
    } catch {
      // Telemetry must never break execution.
    }
  }

  /**
   * Revalidates chain ID, contract targets, balances, allowances and route
   * validity/expiry immediately before submission. Throws on any violation.
   * (#1667, #1668)
   */
  public async revalidatePreconditions(
    target: string,
    preconditions: QuoteExecutionPreconditions,
    nowMs: number = Date.now()
  ): Promise<void> {
    const reject = (reason: string, quoteAgeMs?: number): never => {
      this.recordDecision({
        routeId: preconditions.routeId,
        chainId: preconditions.chainId,
        target,
        outcome: 'rejected',
        reason,
        quoteAgeMs,
        timestampMs: nowMs,
      });
      throw new Error(`[PRECONDITION_FAILED] ${reason}`);
    };

    // 1. Route validity / expiry (stale quote guard)
    if (!Number.isFinite(preconditions.expiresAtMs) || preconditions.expiresAtMs <= nowMs) {
      reject('Quote expired or has invalid validity window', nowMs - (preconditions.expiresAtMs - 1));
    }

    // 2. Chain ID must match the connected provider
    const network = await this.provider.getNetwork();
    const actualChainId = Number(network.chainId);
    if (actualChainId !== preconditions.chainId) {
      reject(`Chain ID mismatch: expected ${preconditions.chainId}, got ${actualChainId}`);
    }

    // 3. Contract target must be allowlisted
    const normalizedTarget = ethers.getAddress(target);
    const allowed = preconditions.allowedTargets.map((t) => {
      try {
        return ethers.getAddress(t);
      } catch {
        return t;
      }
    });
    if (!allowed.includes(normalizedTarget)) {
      reject(`Target ${normalizedTarget} is not in the allowlisted route targets`);
    }

    // 4. Balance check (native or ERC-20)
    if (preconditions.minBalance !== undefined) {
      if (preconditions.tokenAddress) {
        const token = new ethers.Contract(
          ethers.getAddress(preconditions.tokenAddress),
          ['function balanceOf(address) view returns (uint256)'],
          this.provider
        );
        const balance: bigint = await token.balanceOf(this.wallet.address);
        if (balance < preconditions.minBalance) {
          reject(`Insufficient token balance: have ${balance}, need ${preconditions.minBalance}`);
        }
      } else {
        const balance = await this.provider.getBalance(this.wallet.address);
        if (balance < preconditions.minBalance) {
          reject(`Insufficient native balance: have ${balance}, need ${preconditions.minBalance}`);
        }
      }
    }

    // 5. Allowance check (ERC-20 only)
    if (preconditions.minAllowance !== undefined && preconditions.tokenAddress) {
      const spender = ethers.getAddress(preconditions.spender ?? normalizedTarget);
      const token = new ethers.Contract(
        ethers.getAddress(preconditions.tokenAddress),
        ['function allowance(address,address) view returns (uint256)'],
        this.provider
      );
      const allowance: bigint = await token.allowance(this.wallet.address, spender);
      if (allowance < preconditions.minAllowance) {
        reject(`Insufficient allowance for spender ${spender}: have ${allowance}, need ${preconditions.minAllowance}`);
      }
    }

    this.recordDecision({
      routeId: preconditions.routeId,
      chainId: preconditions.chainId,
      target: normalizedTarget,
      outcome: 'approved',
      timestampMs: nowMs,
    });
  }

  /**
   * Bounds any provider call so a hung RPC cannot stall execution. (#1666)
   */
  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`[PRECONDITION_TIMEOUT] ${label} timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Revalidates chain ID, contract targets, balances, allowances and route
   * validity window immediately before sending. Fails closed on any mismatch
   * or provider failure. (#1659, #1666)
   */
  public async validateExecutionPreconditions(
    txPayload: Omit<EVMTransactionPayload, 'nonce' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>,
    preconditions: ExecutionPreconditions,
    timeoutMs = 5_000
  ): Promise<PreconditionValidationResult> {
    const reasons: string[] = [];
    const now = Date.now();

    // 1. Route validity window / quote freshness
    if (!Number.isFinite(preconditions.validUntilMs) || now > preconditions.validUntilMs) {
      reasons.push(`Route/quote expired (validUntilMs=${preconditions.validUntilMs}, now=${now}).`);
    }
    if (
      preconditions.quotedAtMs !== undefined &&
      preconditions.maxQuoteAgeMs !== undefined &&
      now - preconditions.quotedAtMs > preconditions.maxQuoteAgeMs
    ) {
      reasons.push(`Quote is stale (age=${now - preconditions.quotedAtMs}ms > max=${preconditions.maxQuoteAgeMs}ms).`);
    }

    // 2. Contract target allowlist
    const normalizedTo = txPayload.to?.toLowerCase();
    const allowed = new Set((preconditions.allowedTargets || []).map((t) => t.toLowerCase()));
    if (!normalizedTo || !ethers.isAddress(normalizedTo)) {
      reasons.push(`Invalid transaction target: ${txPayload.to}`);
    } else if (!allowed.has(normalizedTo)) {
      reasons.push(`Transaction target ${normalizedTo} is not in the supported route registry.`);
    }

    // 3. Chain ID revalidation (bounded)
    try {
      const network = await this.withTimeout(this.provider.getNetwork(), timeoutMs, 'getNetwork');
      if (Number(network.chainId) !== preconditions.expectedChainId) {
        reasons.push(`Chain ID mismatch: expected ${preconditions.expectedChainId}, got ${Number(network.chainId)}.`);
      }
    } catch (err) {
      reasons.push(`Chain ID revalidation failed: ${(err as Error).message}`);
    }

    // 4. Native balance check (bounded)
    if (preconditions.minNativeBalanceWei !== undefined) {
      try {
        const balance = await this.withTimeout(this.provider.getBalance(this.wallet.address), timeoutMs, 'getBalance');
        if (balance < preconditions.minNativeBalanceWei) {
          reasons.push(`Insufficient native balance: have ${balance}, need ${preconditions.minNativeBalanceWei}.`);
        }
      } catch (err) {
        reasons.push(`Balance revalidation failed: ${(err as Error).message}`);
      }
    }

    // 5. ERC-20 allowance checks (bounded)
    if (preconditions.requiredAllowances && preconditions.requiredAllowances.length > 0) {
      const erc20 = new ethers.Interface(ERC20_ALLOWANCE_ABI);
      for (const req of preconditions.requiredAllowances) {
        try {
          if (!ethers.isAddress(req.token) || !ethers.isAddress(req.spender)) {
            reasons.push(`Invalid allowance target/spender: ${req.token}/${req.spender}.`);
            continue;
          }
          const contract = new ethers.Contract(req.token, erc20, this.provider);
          const allowance: bigint = await this.withTimeout(
            contract.allowance(this.wallet.address, req.spender) as Promise<bigint>,
            timeoutMs,
            `allowance(${req.token})`
          );
          if (allowance < req.amount) {
            reasons.push(`Insufficient allowance for ${req.token}: have ${allowance}, need ${req.amount}.`);
          }
        } catch (err) {
          reasons.push(`Allowance revalidation failed for ${req.token}: ${(err as Error).message}`);
        }
      }
    }

    return { ok: reasons.length === 0, reasons };
  }

  /**
   * Sends a transaction only after execution preconditions pass. Fails closed
   * and never silently falls back to an unvalidated route. (#1659, #1666)
   */
  public async sendValidatedTransaction(
    txPayload: Omit<EVMTransactionPayload, 'nonce' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>,
    preconditions: ExecutionPreconditions,
    feeParams: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint },
    timeoutMs = 5_000
  ): Promise<ethers.TransactionResponse> {
    const validation = await this.validateExecutionPreconditions(txPayload, preconditions, timeoutMs);
    if (!validation.ok) {
      console.error(`[PRECONDITION_FAILED] Refusing to send transaction: ${validation.reasons.join(' | ')}`);
      throw new Error(`Execution preconditions failed: ${validation.reasons.join('; ')}`);
    }

    const { safeMaxFee, safePriorityFee } = this.validateAndCapFees(feeParams.maxFeePerGas, feeParams.maxPriorityFeePerGas);
    const nonce = await this.withTimeout(this.provider.getTransactionCount(this.wallet.address, 'pending'), timeoutMs, 'getTransactionCount');

    const tx: ethers.TransactionRequest = {
      to: txPayload.to,
      data: txPayload.data,
      value: txPayload.value,
      nonce,
      maxFeePerGas: safeMaxFee,
      maxPriorityFeePerGas: safePriorityFee,
      type: 2,
    };

    return await this.wallet.sendTransaction(tx);
  }

  /**
   * Enforces fee cap bounds on transaction parameters. (#1316)
   */
  public validateAndCapFees(maxFee: bigint, priorityFee: bigint): { safeMaxFee: bigint; safePriorityFee: bigint } {
    if (maxFee > this.config.maxFeePerGasWei) {
      console.warn(`[FEE_CAP_GUARD] Proposed maxFeePerGas (${ethers.formatUnits(maxFee, 'gwei')} Gwei) exceeds max cap (${ethers.formatUnits(this.config.maxFeePerGasWei, 'gwei')} Gwei). Capping to maximum allowed.`);
    }

    const safeMaxFee = maxFee > this.config.maxFeePerGasWei ? this.config.maxFeePerGasWei : maxFee;
    const safePriorityFee = priorityFee > this.config.maxPriorityFeePerGasWei ? this.config.maxPriorityFeePerGasWei : priorityFee;

    return { safeMaxFee, safePriorityFee };
  }

  /**
   * Builds and submits a transaction replacement with fee bumping and safeguard checks. (#1316)
   */
  public async submitReplacementTransaction(
    nonce: number,
    originalMaxFee: bigint,
    originalPriorityFee: bigint,
    txPayload: Omit<EVMTransactionPayload, 'nonce' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>,
    preconditions?: QuoteExecutionPreconditions
  ): Promise<ethers.TransactionResponse> {
    // 0. Revalidate execution-time preconditions before any replacement is sent.
    //    Fee bumping must never bypass chain/target/balance/allowance/expiry checks.
    if (preconditions) {
      await this.revalidatePreconditions(txPayload.to, preconditions);
    }

    const attempts = (this.replacementAttempts.get(nonce) || 0) + 1;

    // 1. Guard against infinite replacement loops
    if (attempts > this.config.maxReplacementAttempts) {
      console.error(`[REPLACEMENT_GUARD] Nonce ${nonce} reached maximum replacement attempts (${this.config.maxReplacementAttempts}). Escalating to operator.`);
      throw new Error(`Replacement attempt limit reached for nonce ${nonce}. Operator intervention required.`);
    }

    // 2. Calculate bumped fee (min 10% bump as per EIP-1559)
    const bumpMultiplier = BigInt(100 + this.config.minBumpingPercentage);
    const bumpedMaxFee = (originalMaxFee * bumpMultiplier) / 100n;
    const bumpedPriorityFee = (originalPriorityFee * bumpMultiplier) / 100n;

    // 3. Apply fee caps to bumped values
    const { safeMaxFee, safePriorityFee } = this.validateAndCapFees(bumpedMaxFee, bumpedPriorityFee);

    // Ensure bumped fee is strictly higher than original (EIP-1559 rule)
    if (safeMaxFee <= originalMaxFee) {
      throw new Error(`Bumped max fee (${safeMaxFee}) does not exceed original max fee (${originalMaxFee}) due to cap enforcement.`);
    }

    this.replacementAttempts.set(nonce, attempts);

    const tx: ethers.TransactionRequest = {
      to: txPayload.to,
      data: txPayload.data,
      value: txPayload.value,
      nonce,
      maxFeePerGas: safeMaxFee,
      maxPriorityFeePerGas: safePriorityFee,
      type: 2, // EIP-1559
    };

    console.info(`[TX_REPLACEMENT] Submitting replacement for nonce ${nonce} (Attempt ${attempts}/${this.config.maxReplacementAttempts}) with maxFee: ${ethers.formatUnits(safeMaxFee, 'gwei')} Gwei`);

    return await this.wallet.sendTransaction(tx);
  }

  /**
   * Submits a fresh transaction after revalidating execution-time preconditions.
   * Rejects expired quotes and unsafe targets before signing. (#1667, #1668)
   */
  public async submitTransaction(
    txPayload: Omit<EVMTransactionPayload, 'nonce' | 'maxFeePerGas' | 'maxPriorityFeePerGas'>,
    preconditions: QuoteExecutionPreconditions,
    proposedMaxFee: bigint,
    proposedPriorityFee: bigint
  ): Promise<ethers.TransactionResponse> {
    await this.revalidatePreconditions(txPayload.to, preconditions);

    const { safeMaxFee, safePriorityFee } = this.validateAndCapFees(proposedMaxFee, proposedPriorityFee);
    const nonce = await this.provider.getTransactionCount(this.wallet.address, 'pending');

    const tx: ethers.TransactionRequest = {
      to: txPayload.to,
      data: txPayload.data,
      value: txPayload.value,
      nonce,
      maxFeePerGas: safeMaxFee,
      maxPriorityFeePerGas: safePriorityFee,
      type: 2, // EIP-1559
    };

    return await this.wallet.sendTransaction(tx);
  }
}