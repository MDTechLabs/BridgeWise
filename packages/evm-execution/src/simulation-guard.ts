import { ethers } from 'ethers';

export interface ExpectedSimulationOutcome {
  targetContract: string;
  expectedReturnValue?: string; // Optional expected hex string output
  maxGasEstimateAllowed: bigint;
  allowRevert?: boolean;
}

export interface SimulationMismatchAlert {
  alertType: 'SIMULATION_REVERT' | 'GAS_EXCEEDED_BOUND' | 'RETURN_DATA_MISMATCH';
  chainId: number;
  targetContract: string;
  nonce: number;
  reason: string;
  timestamp: string;
}

export type SimulationGuardAlertType =
  | SimulationMismatchAlert['alertType']
  | 'CHAIN_ID_MISMATCH'
  | 'TARGET_NOT_ALLOWED'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_ALLOWANCE'
  | 'ROUTE_IDENTITY_MISMATCH'
  | 'STALE_QUOTE'
  | 'PREFLIGHT_TIMEOUT'
  | 'PREFLIGHT_PROVIDER_ERROR';

export interface SimulationGuardTelemetryEvent {
  event: 'simulation_guard_preflight' | 'simulation_guard_outcome';
  alertType?: SimulationGuardAlertType;
  chainId: number;
  targetContract: string;
  nonce: number;
  routeId?: string;
  quoteAgeMs?: number;
  gasEstimate?: string;
  success: boolean;
  reason?: string;
  timestamp: string;
}

export interface SimulationGuardTelemetrySink {
  record(event: SimulationGuardTelemetryEvent): void;
}

export interface RouteIdentity {
  /** Stable identifier for the route (e.g. hash of chain/asset/provider tuple). */
  routeId: string;
  /** Chain the route was quoted for. */
  chainId: number;
  /** Supported asset registry entries the route hops through (lowercased addresses). */
  supportedAssets: string[];
  /** Supported contract targets the route may call (lowercased addresses). */
  allowedTargets: string[];
  /** Epoch millis at which the quote was produced. */
  quotedAt: number;
  /** Maximum age (ms) the quote remains valid for execution. */
  maxQuoteAgeMs: number;
}

export interface SimulationGuardPreflightOptions {
  /** Route identity + freshness metadata to revalidate before simulation. */
  route?: RouteIdentity;
  /** Asset (ERC20) address whose balance/allowance must be checked, if any. */
  assetAddress?: string;
  /** Owner of the asset balance/allowance (defaults to tx.from). */
  ownerAddress?: string;
  /** Spender that must be approved (defaults to tx.to / expected.targetContract). */
  spenderAddress?: string;
  /** Minimum balance required (in asset base units). */
  minBalance?: bigint;
  /** Minimum allowance required (in asset base units). */
  minAllowance?: bigint;
  /** Native value (wei) that must be available on the sender. */
  requiredNativeValue?: bigint;
  /** Bound for each preflight RPC call in ms. */
  preflightTimeoutMs?: number;
  /** Optional telemetry sink for sanitized decision/outcome records. */
  telemetry?: SimulationGuardTelemetrySink;
}

const DEFAULT_PREFLIGHT_TIMEOUT_MS = 10_000;

const ERC20_ABI = [
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
];

function normalizeAddress(address: string): string {
  return address.trim().toLowerCase();
}

function sanitizeReason(reason: string): string {
  // Strip anything that looks like a hex secret / long token and cap length.
  return reason
    .replace(/0x[a-fA-F0-9]{64,}/g, '0x[redacted]')
    .replace(/\s+/g, ' ')
    .slice(0, 240);
}

export class EVMSimulationGuard {
  constructor(
    private readonly provider: ethers.JsonRpcProvider,
    private readonly chainId: number,
    private readonly alertHandler: (alert: SimulationMismatchAlert) => void
  ) {}

  /**
   * Dry-runs transaction via eth_call and eth_estimateGas prior to signing and broadcasting. (#1318)
   * Revalidates chain ID, contract targets, balances, allowances, route identity and quote
   * freshness before simulation. All failures are fail-closed. (#1659)
   */
  public async simulateAndVerify(
    tx: ethers.TransactionRequest,
    expected: ExpectedSimulationOutcome,
    options: SimulationGuardPreflightOptions = {}
  ): Promise<{ success: boolean; gasEstimate: bigint }> {
    const nonce = typeof tx.nonce === 'number' ? tx.nonce : -1;
    const target = tx.to ? tx.to.toString() : expected.targetContract;
    const telemetry = options.telemetry;

    const emit = (event: SimulationGuardTelemetryEvent) => {
      try {
        telemetry?.record(event);
      } catch {
        // Telemetry must never break execution.
      }
    };

    const failClosed = (
      alertType: SimulationGuardAlertType,
      reason: string,
      extra?: Partial<SimulationGuardTelemetryEvent>
    ): never => {
      const safeReason = sanitizeReason(reason);
      emit({
        event: 'simulation_guard_outcome',
        alertType,
        chainId: this.chainId,
        targetContract: target,
        nonce,
        routeId: options.route?.routeId,
        success: false,
        reason: safeReason,
        timestamp: new Date().toISOString(),
        ...extra,
      });
      if (
        alertType === 'SIMULATION_REVERT' ||
        alertType === 'GAS_EXCEEDED_BOUND' ||
        alertType === 'RETURN_DATA_MISMATCH'
      ) {
        this.alertHandler({
          alertType,
          chainId: this.chainId,
          targetContract: target,
          nonce,
          reason: safeReason,
          timestamp: new Date().toISOString(),
        });
      }
      throw new Error(
        `Simulation preflight failed (${alertType}) on chain ${this.chainId} for target ${target}: ${safeReason}`
      );
    };

    const timeoutMs = options.preflightTimeoutMs ?? DEFAULT_PREFLIGHT_TIMEOUT_MS;

    const withTimeout = async <T>(promise: Promise<T>, label: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          promise,
          new Promise<T>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Preflight timeout after ${timeoutMs}ms during ${label}`)),
              timeoutMs
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    emit({
      event: 'simulation_guard_preflight',
      chainId: this.chainId,
      targetContract: target,
      nonce,
      routeId: options.route?.routeId,
      success: true,
      timestamp: new Date().toISOString(),
    });

    // 0. Revalidate chain ID against the provider.
    try {
      const network = await withTimeout(this.provider.getNetwork(), 'getNetwork');
      if (Number(network.chainId) !== this.chainId) {
        failClosed(
          'CHAIN_ID_MISMATCH',
          `Provider chainId ${network.chainId} does not match expected chainId ${this.chainId}`
        );
      }
    } catch (error: any) {
      if (error?.message?.includes('Simulation preflight failed')) throw error;
      failClosed(
        'PREFLIGHT_PROVIDER_ERROR',
        error?.message || 'Failed to resolve provider network during preflight'
      );
    }

    // 1. Revalidate contract targets against the supported registry / route.
    const normalizedTarget = normalizeAddress(target);
    if (options.route) {
      const allowed = options.route.allowedTargets.map(normalizeAddress);
      if (allowed.length > 0 && !allowed.includes(normalizedTarget)) {
        failClosed(
          'TARGET_NOT_ALLOWED',
          `Target ${normalizedTarget} is not in the supported target registry for route ${options.route.routeId}`
        );
      }
      if (options.route.chainId !== this.chainId) {
        failClosed(
          'CHAIN_ID_MISMATCH',
          `Route ${options.route.routeId} was quoted for chain ${options.route.chainId}, not ${this.chainId}`
        );
      }
      if (options.assetAddress) {
        const supportedAssets = options.route.supportedAssets.map(normalizeAddress);
        if (
          supportedAssets.length > 0 &&
          !supportedAssets.includes(normalizeAddress(options.assetAddress))
        ) {
          failClosed(
            'TARGET_NOT_ALLOWED',
            `Asset ${normalizeAddress(options.assetAddress)} is not in the supported asset registry for route ${options.route.routeId}`
          );
        }
      }
    }

    // 2. Revalidate quote freshness.
    if (options.route) {
      const ageMs = Date.now() - options.route.quotedAt;
      if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > options.route.maxQuoteAgeMs) {
        failClosed(
          'STALE_QUOTE',
          `Quote for route ${options.route.routeId} is stale (age ${ageMs}ms, max ${options.route.maxQuoteAgeMs}ms)`,
          { quoteAgeMs: ageMs }
        );
      }
    }

    // 3. Revalidate native balance for value-bearing transactions.
    const from = tx.from ? tx.from.toString() : options.ownerAddress;
    const requiredNative =
      options.requiredNativeValue ??
      (tx.value !== undefined && tx.value !== null ? BigInt(tx.value.toString()) : 0n);
    if (from && requiredNative > 0n) {
      try {
        const balance = await withTimeout(this.provider.getBalance(from), 'getBalance');
        if (balance < requiredNative) {
          failClosed(
            'INSUFFICIENT_BALANCE',
            `Native balance ${balance.toString()} is below required value ${requiredNative.toString()}`
          );
        }
      } catch (error: any) {
        if (error?.message?.includes('Simulation preflight failed')) throw error;
        failClosed(
          'PREFLIGHT_PROVIDER_ERROR',
          error?.message || 'Failed to fetch native balance during preflight'
        );
      }
    }

    // 4. Revalidate ERC20 balance and allowance when an asset is specified.
    if (options.assetAddress) {
      const owner = options.ownerAddress ?? from;
      const spender = options.spenderAddress ?? target;
      if (!owner) {
        failClosed(
          'INSUFFICIENT_BALANCE',
          'Cannot verify asset balance without an owner address'
        );
      }
      const token = new ethers.Contract(options.assetAddress, ERC20_ABI, this.provider);
      try {
        if (options.minBalance !== undefined) {
          const balance: bigint = await withTimeout(
            token.balanceOf(owner) as Promise<bigint>,
            'balanceOf'
          );
          if (balance < options.minBalance) {
            failClosed(
              'INSUFFICIENT_BALANCE',
              `Asset balance ${balance.toString()} is below required ${options.minBalance.toString()}`
            );
          }
        }
        if (options.minAllowance !== undefined) {
          const allowance: bigint = await withTimeout(
            token.allowance(owner, spender) as Promise<bigint>,
            'allowance'
          );
          if (allowance < options.minAllowance) {
            failClosed(
              'INSUFFICIENT_ALLOWANCE',
              `Asset allowance ${allowance.toString()} is below required ${options.minAllowance.toString()}`
            );
          }
        }
      } catch (error: any) {
        if (error?.message?.includes('Simulation preflight failed')) throw error;
        failClosed(
          'PREFLIGHT_PROVIDER_ERROR',
          error?.message || 'Failed to fetch asset balance/allowance during preflight'
        );
      }
    }

    try {
      // 5. Dry run execution via eth_call
      const returnData = await withTimeout(this.provider.call(tx), 'eth_call');

      if (expected.expectedReturnValue && returnData !== expected.expectedReturnValue) {
        failClosed(
          'RETURN_DATA_MISMATCH',
          `Simulation returned ${returnData}, expected ${expected.expectedReturnValue}`
        );
      }

      // 6. Estimate gas usage
      const gasEstimate = await withTimeout(this.provider.estimateGas(tx), 'estimateGas');

      if (gasEstimate > expected.maxGasEstimateAllowed) {
        failClosed(
          'GAS_EXCEEDED_BOUND',
          `Estimated gas (${gasEstimate}) exceeded max threshold (${expected.maxGasEstimateAllowed})`,
          { gasEstimate: gasEstimate.toString() }
        );
      }

      emit({
        event: 'simulation_guard_outcome',
        chainId: this.chainId,
        targetContract: target,
        nonce,
        routeId: options.route?.routeId,
        gasEstimate: gasEstimate.toString(),
        success: true,
        timestamp: new Date().toISOString(),
      });

      return { success: true, gasEstimate };
    } catch (error: any) {
      if (error?.message?.includes('Simulation preflight failed')) {
        throw error; // Re-throw custom validation error
      }

      // Handle RPC revert / simulation failure (fail-closed)
      failClosed(
        'SIMULATION_REVERT',
        error?.reason || error?.message || 'Execution dry-run reverted on RPC node'
      );
    }
  }
}