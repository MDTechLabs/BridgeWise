export interface ChainGasParameters {
  /** Chain identifier the gas parameters belong to. */
  chainId: number;
  /** Native token symbol used for display, e.g. "ETH", "MATIC". */
  nativeSymbol: string;
  /** Number of decimals of the native token (e.g. 18). */
  nativeDecimals: number;
  /** Gas price in wei per gas unit. */
  gasPriceWei: bigint;
  /** Optional EIP-1559 max fee per gas in wei. */
  maxFeePerGasWei?: bigint;
  /** Optional EIP-1559 max priority fee per gas in wei. */
  maxPriorityFeePerGasWei?: bigint;
  /** Optional hard cap on gas units accepted from providers. */
  maxGasLimit?: bigint;
}

export interface NativeUnitConversionInputs {
  /** Native token price expressed in a common quote currency (e.g. USD). */
  nativePriceInQuoteCurrency: number;
  /** Quote currency symbol, e.g. "USD". */
  quoteCurrencySymbol: string;
  /** Optional number of decimals for the quote currency display. */
  quoteCurrencyDecimals?: number;
}

export interface GasEstimateRequest {
  /** Source chain gas parameters. */
  source: ChainGasParameters;
  /** Destination chain gas parameters. */
  destination: ChainGasParameters;
  /** Estimated gas units required on the source chain. */
  sourceGasUnits: bigint;
  /** Estimated gas units required on the destination chain. */
  destinationGasUnits: bigint;
  /** Native-unit conversion inputs for the source chain. */
  sourceConversion: NativeUnitConversionInputs;
  /** Native-unit conversion inputs for the destination chain. */
  destinationConversion: NativeUnitConversionInputs;
  /** Maximum time to wait for provider data, in milliseconds. */
  timeoutMs?: number;
  /** Optional abort signal supplied by the caller. */
  signal?: AbortSignal;
}

export interface NativeGasCost {
  /** Chain identifier. */
  chainId: number;
  /** Native token symbol. */
  nativeSymbol: string;
  /** Native token decimals. */
  nativeDecimals: number;
  /** Gas units used for the estimate. */
  gasUnits: bigint;
  /** Effective gas price in wei per gas unit. */
  gasPriceWei: bigint;
  /** Total gas cost in wei. */
  costWei: bigint;
  /** Total gas cost in native units as a decimal string. */
  costNative: string;
  /** Total gas cost in the quote currency as a decimal string. */
  costInQuoteCurrency: string;
  /** Quote currency symbol. */
  quoteCurrencySymbol: string;
}

export interface GasEstimateResult {
  source: NativeGasCost;
  destination: NativeGasCost;
  /** Total gas cost across both chains in the quote currency. */
  totalInQuoteCurrency: string;
  /** Quote currency symbol. */
  quoteCurrencySymbol: string;
  /** Timestamp (ms since epoch) when the estimate was produced. */
  estimatedAt: number;
  /** Whether the estimate was produced within the configured timeout. */
  withinTimeout: boolean;
}

export class GasEstimationError extends Error {
  readonly code: string;
  readonly chainId?: number;

  constructor(code: string, message: string, chainId?: number) {
    super(message);
    this.name = 'GasEstimationError';
    this.code = code;
    this.chainId = chainId;
  }
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_NATIVE_DECIMALS = 36;
const MAX_GAS_UNITS = 30_000_000n;
const MAX_GAS_PRICE_WEI = 10_000_000_000_000n; // 10,000 gwei

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeBigInt(value: unknown): value is bigint {
  return typeof value === 'bigint' && value >= 0n;
}

function assertValidChainParams(params: ChainGasParameters, role: 'source' | 'destination'): void {
  if (!params || typeof params !== 'object') {
    throw new GasEstimationError('INVALID_CHAIN_PARAMS', `Missing ${role} chain gas parameters`);
  }
  if (!Number.isInteger(params.chainId) || params.chainId <= 0) {
    throw new GasEstimationError('INVALID_CHAIN_ID', `Invalid ${role} chainId`, params.chainId);
  }
  if (typeof params.nativeSymbol !== 'string' || params.nativeSymbol.trim().length === 0) {
    throw new GasEstimationError('INVALID_NATIVE_SYMBOL', `Invalid ${role} native symbol`, params.chainId);
  }
  if (
    !Number.isInteger(params.nativeDecimals) ||
    params.nativeDecimals < 0 ||
    params.nativeDecimals > MAX_NATIVE_DECIMALS
  ) {
    throw new GasEstimationError('INVALID_NATIVE_DECIMALS', `Invalid ${role} native decimals`, params.chainId);
  }
  if (!isNonNegativeBigInt(params.gasPriceWei) || params.gasPriceWei <= 0n) {
    throw new GasEstimationError('INVALID_GAS_PRICE', `Invalid ${role} gas price`, params.chainId);
  }
  if (params.gasPriceWei > MAX_GAS_PRICE_WEI) {
    throw new GasEstimationError('GAS_PRICE_OUT_OF_RANGE', `${role} gas price exceeds safety bound`, params.chainId);
  }
  if (params.maxFeePerGasWei !== undefined) {
    if (!isNonNegativeBigInt(params.maxFeePerGasWei) || params.maxFeePerGasWei <= 0n) {
      throw new GasEstimationError('INVALID_MAX_FEE', `Invalid ${role} maxFeePerGas`, params.chainId);
    }
    if (params.maxFeePerGasWei > MAX_GAS_PRICE_WEI) {
      throw new GasEstimationError('MAX_FEE_OUT_OF_RANGE', `${role} maxFeePerGas exceeds safety bound`, params.chainId);
    }
  }
  if (params.maxPriorityFeePerGasWei !== undefined) {
    if (!isNonNegativeBigInt(params.maxPriorityFeePerGasWei) || params.maxPriorityFeePerGasWei < 0n) {
      throw new GasEstimationError('INVALID_PRIORITY_FEE', `Invalid ${role} maxPriorityFeePerGas`, params.chainId);
    }
    if (params.maxPriorityFeePerGasWei > MAX_GAS_PRICE_WEI) {
      throw new GasEstimationError(
        'PRIORITY_FEE_OUT_OF_RANGE',
        `${role} maxPriorityFeePerGas exceeds safety bound`,
        params.chainId,
      );
    }
    if (params.maxFeePerGasWei !== undefined && params.maxPriorityFeePerGasWei > params.maxFeePerGasWei) {
      throw new GasEstimationError(
        'PRIORITY_FEE_EXCEEDS_MAX_FEE',
        `${role} maxPriorityFeePerGas exceeds maxFeePerGas`,
        params.chainId,
      );
    }
  }
  if (params.maxGasLimit !== undefined) {
    if (!isNonNegativeBigInt(params.maxGasLimit) || params.maxGasLimit <= 0n) {
      throw new GasEstimationError('INVALID_MAX_GAS_LIMIT', `Invalid ${role} maxGasLimit`, params.chainId);
    }
  }
}

function assertValidConversion(conversion: NativeUnitConversionInputs, role: 'source' | 'destination'): void {
  if (!conversion || typeof conversion !== 'object') {
    throw new GasEstimationError('INVALID_CONVERSION', `Missing ${role} native unit conversion inputs`);
  }
  if (!isFinitePositiveNumber(conversion.nativePriceInQuoteCurrency)) {
    throw new GasEstimationError(
      'INVALID_NATIVE_PRICE',
      `Invalid ${role} native price in quote currency`,
    );
  }
  if (
    typeof conversion.quoteCurrencySymbol !== 'string' ||
    conversion.quoteCurrencySymbol.trim().length === 0
  ) {
    throw new GasEstimationError('INVALID_QUOTE_CURRENCY', `Invalid ${role} quote currency symbol`);
  }
  if (
    conversion.quoteCurrencyDecimals !== undefined &&
    (!Number.isInteger(conversion.quoteCurrencyDecimals) ||
      conversion.quoteCurrencyDecimals < 0 ||
      conversion.quoteCurrencyDecimals > MAX_NATIVE_DECIMALS)
  ) {
    throw new GasEstimationError('INVALID_QUOTE_DECIMALS', `Invalid ${role} quote currency decimals`);
  }
}

function sanitizeGasUnits(gasUnits: bigint, params: ChainGasParameters, role: 'source' | 'destination'): bigint {
  if (!isNonNegativeBigInt(gasUnits) || gasUnits <= 0n) {
    throw new GasEstimationError('INVALID_GAS_UNITS', `Invalid ${role} gas units`, params.chainId);
  }
  const hardCap = params.maxGasLimit ?? MAX_GAS_UNITS;
  if (gasUnits > hardCap) {
    throw new GasEstimationError(
      'GAS_UNITS_OUT_OF_RANGE',
      `${role} gas units exceed safety bound`,
      params.chainId,
    );
  }
  return gasUnits;
}

function effectiveGasPriceWei(params: ChainGasParameters): bigint {
  if (params.maxFeePerGasWei !== undefined) {
    return params.maxFeePerGasWei;
  }
  return params.gasPriceWei;
}

function formatUnits(value: bigint, decimals: number): string {
  if (decimals === 0) {
    return value.toString();
  }
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const fraction = abs % base;
  const fractionStr = fraction.toString().padStart(decimals, '0').replace(/0+$/, '');
  const result = fractionStr.length > 0 ? `${whole.toString()}.${fractionStr}` : whole.toString();
  return negative ? `-${result}` : result;
}

function multiplyDecimalString(value: bigint, decimals: number, multiplier: number, resultDecimals: number): string {
  // Convert value to a scaled integer, multiply by multiplier, then format.
  const scale = 10n ** BigInt(decimals);
  const multiplierScaled = BigInt(Math.round(multiplier * 1e6));
  const product = (value * multiplierScaled) / (scale * 1_000_000n);
  return formatUnits(product, resultDecimals);
}

function computeNativeGasCost(
  params: ChainGasParameters,
  gasUnits: bigint,
  conversion: NativeUnitConversionInputs,
  role: 'source' | 'destination',
): NativeGasCost {
  const sanitizedUnits = sanitizeGasUnits(gasUnits, params, role);
  const priceWei = effectiveGasPriceWei(params);
  const costWei = sanitizedUnits * priceWei;

  const costNative = formatUnits(costWei, params.nativeDecimals);
  const quoteDecimals = conversion.quoteCurrencyDecimals ?? 2;
  const costInQuoteCurrency = multiplyDecimalString(
    costWei,
    params.nativeDecimals,
    conversion.nativePriceInQuoteCurrency,
    quoteDecimals,
  );

  return {
    chainId: params.chainId,
    nativeSymbol: params.nativeSymbol,
    nativeDecimals: params.nativeDecimals,
    gasUnits: sanitizedUnits,
    gasPriceWei: priceWei,
    costWei,
    costNative,
    costInQuoteCurrency,
    quoteCurrencySymbol: conversion.quoteCurrencySymbol,
  };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new GasEstimationError('TIMEOUT', `Gas estimation timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new GasEstimationError('ABORTED', 'Gas estimation was aborted'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Produces bounded gas cost estimates in both source and destination native units.
 *
 * Provider-supplied gas data is treated as untrusted: values are validated against
 * safety bounds and malformed or missing data results in a typed error rather than
 * a silent fallback.
 */
export async function estimateGasSafely(request: GasEstimateRequest): Promise<GasEstimateResult> {
  if (!request || typeof request !== 'object') {
    throw new GasEstimationError('INVALID_REQUEST', 'Gas estimate request is required');
  }

  const timeoutMs =
    request.timeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : Math.min(Math.max(request.timeoutMs, 1), MAX_TIMEOUT_MS);

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new GasEstimationError('INVALID_TIMEOUT', 'timeoutMs must be a positive finite number');
  }

  assertValidChainParams(request.source, 'source');
  assertValidChainParams(request.destination, 'destination');
  assertValidConversion(request.sourceConversion, 'source');
  assertValidConversion(request.destinationConversion, 'destination');

  if (request.source.chainId === request.destination.chainId) {
    throw new GasEstimationError(
      'SAME_CHAIN',
      'Source and destination chains must differ',
      request.source.chainId,
    );
  }

  const startedAt = Date.now();

  const compute = async (): Promise<GasEstimateResult> => {
    const source = computeNativeGasCost(
      request.source,
      request.sourceGasUnits,
      request.sourceConversion,
      'source',
    );
    const destination = computeNativeGasCost(
      request.destination,
      request.destinationGasUnits,
      request.destinationConversion,
      'destination',
    );

    const quoteDecimals = request.sourceConversion.quoteCurrencyDecimals ?? 2;
    const totalScaled =
      BigInt(Math.round(Number(source.costInQuoteCurrency) * 10 ** quoteDecimals)) +
      BigInt(Math.round(Number(destination.costInQuoteCurrency) * 10 ** quoteDecimals));

    return {
      source,
      destination,
      totalInQuoteCurrency: formatUnits(totalScaled, quoteDecimals),
      quoteCurrencySymbol: request.sourceConversion.quoteCurrencySymbol,
      estimatedAt: Date.now(),
      withinTimeout: Date.now() - startedAt <= timeoutMs,
    };
  };

  try {
    return await withTimeout(compute(), timeoutMs, request.signal);
  } catch (error) {
    if (error instanceof GasEstimationError) {
      throw error;
    }
    throw new GasEstimationError(
      'ESTIMATION_FAILED',
      error instanceof Error ? error.message : 'Unknown gas estimation failure',
    );
  }
}