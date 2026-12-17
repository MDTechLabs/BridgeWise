import { ethers } from 'ethers';

export interface ExpectedSimulationOutcome {
  targetContract: string;
  expectedReturnValue?: string; // Optional expected hex string output
  maxGasEstimateAllowed: bigint;
  allowRevert?: boolean;
}

export interface SimulationMismatchAlert {
  alertType:
    | 'SIMULATION_REVERT'
    | 'GAS_EXCEEDED_BOUND'
    | 'RETURN_DATA_MISMATCH'
    | 'CHAIN_ID_MISMATCH'
    | 'UNSUPPORTED_TARGET'
    | 'ROUTE_EXPIRED'
    | 'INSUFFICIENT_BALANCE'
    | 'INSUFFICIENT_ALLOWANCE'
    | 'SIMULATION_TIMEOUT';
  chainId: number;
  targetContract: string;
  nonce: number;
  reason: string;
  timestamp: string;
}

export interface ExecutionPreconditions {
  /** Chain ID the transaction is expected to execute on. */
  expectedChainId: number;
  /** Registry of supported contract targets (lowercased addresses). */
  supportedTargets: ReadonlyArray<string>;
  /** Route validity window (epoch ms). */
  routeValidFrom?: number;
  routeValidUntil?: number;
  supportedAssets?: ReadonlyArray<string>;
  minNativeBalance?: bigint;
  /** Optional balance/allowance checks. */
  balanceCheck?: {
    tokenAddress: string;
    owner: string;
    requiredAmount: bigint;
  };
  allowanceCheck?: {
    tokenAddress: string;
    owner: string;
    spender: string;
    requiredAmount: bigint;
  };
}

export interface SimulationGuardOptions {
  /** Hard timeout for each RPC call in milliseconds. Defaults to 10_000. */
  rpcTimeoutMs?: number;
  /** Optional clock injection for deterministic tests. */
  now?: () => number;
}

const ERC20_BALANCE_OF_ABI = ['function balanceOf(address) view returns (uint256)'];
const ERC20_ALLOWANCE_ABI = ['function allowance(address,address) view returns (uint256)'];

export class EVMSimulationGuard {
  private readonly rpcTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly provider: ethers.JsonRpcProvider,
    private readonly chainId: number,
    private readonly alertHandler: (alert: SimulationMismatchAlert) => void,
    options: SimulationGuardOptions = {}
  ) {
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? 10_000;
    this.now = options.now ?? (() => Date.now());
  }

  private async withTimeout<T>(label: string, promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`RPC_TIMEOUT:${label}`)),
            this.rpcTimeoutMs
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private emitAlert(
    alertType: SimulationMismatchAlert['alertType'],
    target: string,
    nonce: number,
    reason: string
  ): void {
    this.alertHandler({
      alertType,
      chainId: this.chainId,
      targetContract: target,
      nonce,
      reason,
      timestamp: new Date(this.now()).toISOString(),
    });
  }

  /**
   * Revalidates execution-time preconditions before any simulation or signing.
   * Treats all RPC responses as untrusted and bounds each call with a timeout.
   */
  public async revalidatePreconditions(
    tx: ethers.TransactionRequest,
    preconditions: ExecutionPreconditions
  ): Promise<void> {
    const nonce = typeof tx.nonce === 'number' ? tx.nonce : -1;
    const target = tx.to ? tx.to.toString() : '';

    // 1. Chain ID revalidation
    if (preconditions.expectedChainId !== this.chainId) {
      this.emitAlert(
        'CHAIN_ID_MISMATCH',
        target,
        nonce,
        `Guard chainId ${this.chainId} does not match expected ${preconditions.expectedChainId}`
      );
      throw new Error(
        `Chain ID mismatch: guard=${this.chainId}, expected=${preconditions.expectedChainId}`
      );
    }

    const network = await this.withTimeout('eth_chainId', this.provider.getNetwork());
    if (Number(network.chainId) !== preconditions.expectedChainId) {
      this.emitAlert(
        'CHAIN_ID_MISMATCH',
        target,
        nonce,
        `RPC chainId ${network.chainId} does not match expected ${preconditions.expectedChainId}`
      );
      throw new Error(
        `RPC chain ID mismatch: rpc=${network.chainId}, expected=${preconditions.expectedChainId}`
      );
    }

    // 2. Contract target validation against supported registry
    const normalizedTarget = target.toLowerCase();
    const supported = preconditions.supportedTargets.map((t) => t.toLowerCase());
    if (!normalizedTarget || !supported.includes(normalizedTarget)) {
      this.emitAlert(
        'UNSUPPORTED_TARGET',
        target,
        nonce,
        `Target ${target} is not in the supported contract registry`
      );
      throw new Error(`Unsupported contract target: ${target}`);
    }

    // 3. Route validity window
    const nowMs = this.now();
    if (
      (preconditions.routeValidFrom !== undefined && nowMs < preconditions.routeValidFrom) ||
      (preconditions.routeValidUntil !== undefined && (!Number.isFinite(preconditions.routeValidUntil) || nowMs >= preconditions.routeValidUntil))
    ) {
      this.emitAlert(
        'ROUTE_EXPIRED',
        target,
        nonce,
        `Route validity window [${preconditions.routeValidFrom ?? '-inf'}, ${
          preconditions.routeValidUntil ?? '+inf'
        }] does not include ${nowMs}`
      );
      throw new Error('Route is outside its validity window');
    }

    if (preconditions.supportedAssets) {
      const supportedAssets = new Set(preconditions.supportedAssets.map(asset => asset.toLowerCase()));
      for (const check of [preconditions.balanceCheck, preconditions.allowanceCheck]) {
        if (check && !supportedAssets.has(check.tokenAddress.toLowerCase())) {
          throw new Error('Simulation preflight uses an unsupported asset');
        }
      }
    }

    const value = tx.value != null ? ethers.getBigInt(tx.value) : 0n;
    const requiredNative = preconditions.minNativeBalance ?? 0n;
    const minNativeBalance = value > requiredNative ? value : requiredNative;
    if (minNativeBalance > 0n) {
      if (typeof tx.from !== 'string' || !tx.from) {
        throw new Error('Simulation preflight requires the native asset owner');
      }
      const balance = await this.withTimeout('getBalance', this.provider.getBalance(tx.from));
      if (balance < minNativeBalance) {
        this.emitAlert('INSUFFICIENT_BALANCE', target, nonce, 'Insufficient native balance');
        throw new Error('Insufficient native balance');
      }
    }

    // 4. Balance check
    if (preconditions.balanceCheck) {
      const { tokenAddress, owner, requiredAmount } = preconditions.balanceCheck;
      const token = new ethers.Contract(tokenAddress, ERC20_BALANCE_OF_ABI, this.provider);
      const balance: bigint = await this.withTimeout(
        'balanceOf',
        token.balanceOf(owner) as Promise<bigint>
      );
      if (balance < requiredAmount) {
        this.emitAlert(
          'INSUFFICIENT_BALANCE',
          target,
          nonce,
          `Balance ${balance} below required ${requiredAmount} for ${tokenAddress}`
        );
        throw new Error(
          `Insufficient balance: have ${balance}, need ${requiredAmount}`
        );
      }
    }

    // 5. Allowance check
    if (preconditions.allowanceCheck) {
      const { tokenAddress, owner, spender, requiredAmount } = preconditions.allowanceCheck;
      const token = new ethers.Contract(tokenAddress, ERC20_ALLOWANCE_ABI, this.provider);
      const allowance: bigint = await this.withTimeout(
        'allowance',
        token.allowance(owner, spender) as Promise<bigint>
      );
      if (allowance < requiredAmount) {
        this.emitAlert(
          'INSUFFICIENT_ALLOWANCE',
          target,
          nonce,
          `Allowance ${allowance} below required ${requiredAmount} for ${tokenAddress}`
        );
        throw new Error(
          `Insufficient allowance: have ${allowance}, need ${requiredAmount}`
        );
      }
    }
  }

  /**
   * Dry-runs transaction via eth_call and eth_estimateGas prior to signing and broadcasting. (#1318)
   */
  public async simulateAndVerify(
    tx: ethers.TransactionRequest,
    expected: ExpectedSimulationOutcome,
    preconditions?: ExecutionPreconditions
  ): Promise<{ success: boolean; gasEstimate: bigint }> {
    const nonce = typeof tx.nonce === 'number' ? tx.nonce : -1;
    const target = tx.to ? tx.to.toString() : expected.targetContract;

    if (preconditions) {
      await this.revalidatePreconditions(tx, preconditions);
    }

    try {
      // 1. Dry run execution via eth_call
      const returnData = await this.withTimeout('eth_call', this.provider.call(tx));

      if (expected.expectedReturnValue && returnData !== expected.expectedReturnValue) {
        const alert: SimulationMismatchAlert = {
          alertType: 'RETURN_DATA_MISMATCH',
          chainId: this.chainId,
          targetContract: target,
          nonce,
          reason: `Simulation returned ${returnData}, expected ${expected.expectedReturnValue}`,
          timestamp: new Date().toISOString(),
        };
        this.alertHandler(alert);
        throw new Error(`Simulation return data mismatch on chain ${this.chainId} for target ${target}`);
      }

      // 2. Estimate gas usage
      const gasEstimate = await this.withTimeout('eth_estimateGas', this.provider.estimateGas(tx));

      if (gasEstimate > expected.maxGasEstimateAllowed) {
        const alert: SimulationMismatchAlert = {
          alertType: 'GAS_EXCEEDED_BOUND',
          chainId: this.chainId,
          targetContract: target,
          nonce,
          reason: `Estimated gas (${gasEstimate}) exceeded max threshold (${expected.maxGasEstimateAllowed})`,
          timestamp: new Date().toISOString(),
        };
        this.alertHandler(alert);
        throw new Error(`Simulation gas estimate (${gasEstimate}) exceeded allowed cap (${expected.maxGasEstimateAllowed})`);
      }

      return { success: true, gasEstimate };
    } catch (error: any) {
      if (error.message?.includes('Simulation')) {
        throw error; // Re-throw custom validation error
      }

      const reason = error.reason || error.message || 'Execution dry-run reverted on RPC node';

      if (typeof error.message === 'string' && error.message.startsWith('RPC_TIMEOUT:')) {
        this.emitAlert('SIMULATION_TIMEOUT', target, nonce, reason);
        throw new Error(`Transaction simulation timed out on chain ${this.chainId}: ${reason}`);
      }

      // Handle RPC revert / simulation failure
      this.emitAlert('SIMULATION_REVERT', target, nonce, reason);

      throw new Error(`Transaction simulation failed on chain ${this.chainId}: ${reason}`);
    }
  }
}