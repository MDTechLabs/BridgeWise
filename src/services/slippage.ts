export interface Route {
  fromChainId: number;
  toChainId: number;
  fromTokenAddress: string;
  toTokenAddress: string;
  amountIn: string; // in wei or smallest unit
  amountOutMin: string; // minimum output amount
  expectedOutput?: string; // quote-provided expected output amount (in wei or smallest unit)
  validUntil?: number; // unix timestamp (ms) after which the quote is stale
  /** Quoted output amount from the provider (in wei or smallest unit). */
  amountOut?: string;
  /** Expected output at the reference/spot price (in wei or smallest unit). */
  expectedAmountOut?: string;
  /** Available liquidity of the route's pool(s) in output token units. */
  liquidity?: string;
  /** Slippage tolerance in basis points (e.g., 50 = 0.5%). */
  slippageBps?: number;
  // other route details...
}

export interface SlippageEstimate {
  slippagePercentage: number; // slippage as a percentage (e.g., 0.5 for 0.5%)
  estimatedLoss: string; // estimated loss in output token amount (in wei or smallest unit)
  expectedOutput: string; // expected output amount without slippage
  quotedOutput: string; // quoted output amount from the provider
  minimumReceived: string; // minimum output amount the user will accept
  priceImpactPercentage: number; // price impact as a percentage (e.g., 1.25 for 1.25%)
  amounts: RouteAmounts;
}

export interface PriceImpactPolicy {
  /** Maximum allowed price impact in basis points (e.g., 100 = 1%). */
  maxPriceImpactBps: number;
}

export interface PriceImpactCheckResult {
  allowed: boolean;
  priceImpactPercentage: number;
  maxPriceImpactPercentage: number;
  reason?: string;
}

const BPS_DENOMINATOR = 10_000n;
const DEFAULT_SLIPPAGE_BPS = 50; // 0.5%

/**
 * Safely parse a non-negative integer amount string (wei or smallest unit).
 * Returns null for missing, malformed, negative or non-integer values.
 */
export function parseAmount(value: string | undefined | null): bigint | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

/**
 * Canonical sentinel used by the supported asset registry to represent the
 * chain's native token (e.g. ETH, BNB, MATIC). Wrapped-native tokens are
 * represented by their real ERC-20 contract address.
 */
export const NATIVE_TOKEN_ADDRESS = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

export interface SupportedAsset {
  chainId: number;
  /** Canonical address: NATIVE_TOKEN_ADDRESS for native, checksummed/0x address for ERC-20. */
  address: string;
  symbol: string;
  decimals: number;
  /** For wrapped-native assets, the canonical native sentinel address. */
  isWrappedNative?: boolean;
  wrappedNativeAddress?: string;
}

export interface SupportedAssetRegistry {
  getAsset(chainId: number, address: string): SupportedAsset | undefined;
  /** Returns the wrapped-native asset for a chain, if the chain has one. */
  getWrappedNative?(chainId: number): SupportedAsset | undefined;
}

export interface RouteAmounts {
  /** Principal amount sent by the user (input token, smallest unit). */
  principal: string;
  /** Bridge/protocol fees in input token smallest unit. */
  fees: string;
  /** Estimated gas cost in input token smallest unit (or native equivalent). */
  gas: string;
  /** Minimum amount the user will receive (output token smallest unit). */
  minimumReceived: string;
  /** Expected output before slippage (output token smallest unit). */
  expectedOutput: string;
}

export class InvalidRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRouteError';
  }
}

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;

/**
 * Normalize an asset identifier to its canonical registry form.
 * - Native sentinel variants (empty string, 'native', 'ETH', etc.) map to NATIVE_TOKEN_ADDRESS.
 * - Wrapped-native addresses are preserved as their ERC-20 contract address.
 * - Malformed addresses throw InvalidRouteError.
 */
export function normalizeAssetIdentifier(
  address: string,
  registry?: SupportedAssetRegistry,
  chainId?: number,
): string {
  if (typeof address !== 'string') {
    throw new InvalidRouteError('Asset identifier must be a string');
  }
  const trimmed = address.trim();
  const lower = trimmed.toLowerCase();

  if (
    trimmed === '' ||
    lower === 'native' ||
    lower === 'eth' ||
    lower === 'bnb' ||
    lower === 'matic' ||
    lower === 'pol' ||
    lower === NATIVE_TOKEN_ADDRESS.toLowerCase()
  ) {
    return NATIVE_TOKEN_ADDRESS;
  }

  if (!ADDRESS_PATTERN.test(trimmed)) {
    throw new InvalidRouteError(`Malformed asset address: ${address}`);
  }

  // If a registry is provided, resolve wrapped-native aliases to canonical form.
  if (registry && chainId !== undefined) {
    const asset = registry.getAsset(chainId, trimmed);
    if (asset) {
      return asset.address;
    }
    const wrapped = registry.getWrappedNative?.(chainId);
    if (wrapped && wrapped.address.toLowerCase() === lower) {
      return wrapped.address;
    }
  }

  return trimmed;
}

function parseRequiredAmount(value: string, field: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) {
    throw new InvalidRouteError(`Invalid ${field}: expected unsigned integer string`);
  }
  const parsed = BigInt(value.trim());
  if (parsed < 0n) {
    throw new InvalidRouteError(`Invalid ${field}: must be non-negative`);
  }
  return parsed;
}

function validateRouteAgainstRegistry(
  route: Route,
  registry: SupportedAssetRegistry,
): { fromAsset: SupportedAsset; toAsset: SupportedAsset } {
  if (!Number.isInteger(route.fromChainId) || route.fromChainId <= 0) {
    throw new InvalidRouteError('Invalid fromChainId');
  }
  if (!Number.isInteger(route.toChainId) || route.toChainId <= 0) {
    throw new InvalidRouteError('Invalid toChainId');
  }

  const fromAddress = normalizeAssetIdentifier(route.fromTokenAddress, registry, route.fromChainId);
  const toAddress = normalizeAssetIdentifier(route.toTokenAddress, registry, route.toChainId);

  const fromAsset = registry.getAsset(route.fromChainId, fromAddress);
  if (!fromAsset) {
    throw new InvalidRouteError(
      `Unsupported input asset ${fromAddress} on chain ${route.fromChainId}`,
    );
  }
  const toAsset = registry.getAsset(route.toChainId, toAddress);
  if (!toAsset) {
    throw new InvalidRouteError(
      `Unsupported output asset ${toAddress} on chain ${route.toChainId}`,
    );
  }
  if (!Number.isInteger(fromAsset.decimals) || fromAsset.decimals < 0 || fromAsset.decimals > 36) {
    throw new InvalidRouteError(`Invalid decimals for input asset ${fromAsset.symbol}`);
  }
  if (!Number.isInteger(toAsset.decimals) || toAsset.decimals < 0 || toAsset.decimals > 36) {
    throw new InvalidRouteError(`Invalid decimals for output asset ${toAsset.symbol}`);
  }
  return { fromAsset, toAsset };
}

/**
 * Compute price impact (in bps) from the expected output at the reference price
 * and the quoted output. Returns null when inputs are invalid or expected output is zero.
 */
export function calculatePriceImpactBps(
  expectedOutput: bigint,
  quotedOutput: bigint,
): bigint | null {
  if (expectedOutput <= 0n || quotedOutput < 0n) {
    return null;
  }
  if (quotedOutput >= expectedOutput) {
    return 0n;
  }
  const impact = ((expectedOutput - quotedOutput) * BPS_DENOMINATOR) / expectedOutput;
  return impact;
}

/**
 * Calculate slippage and price impact for a given route using validated quote data.
 * Throws when required quote data is missing or malformed so callers never act on
 * placeholder estimates.
 */
export function calculateSlippage(
  route: Route,
  registryOrNow: SupportedAssetRegistry | number = Date.now(),
  options?: { fees?: string; gas?: string },
): SlippageEstimate {
  const now = typeof registryOrNow === 'number' ? registryOrNow : Date.now();
  if (!route || typeof route !== 'object') {
    throw new Error('Invalid route: route must be an object');
  }

  if (
    !Number.isInteger(route.fromChainId) ||
    route.fromChainId <= 0 ||
    !Number.isInteger(route.toChainId) ||
    route.toChainId <= 0
  ) {
    throw new Error('Invalid route: chain IDs must be positive integers');
  }

  if (
    typeof route.fromTokenAddress !== 'string' ||
    route.fromTokenAddress.trim() === '' ||
    typeof route.toTokenAddress !== 'string' ||
    route.toTokenAddress.trim() === ''
  ) {
    throw new Error('Invalid route: token addresses must be non-empty strings');
  }

  if (typeof registryOrNow !== 'number') {
    validateRouteAgainstRegistry(route, registryOrNow);
  }

  if (route.validUntil !== undefined) {
    if (typeof route.validUntil !== 'number' || !Number.isFinite(route.validUntil)) {
      throw new Error('Invalid route: validUntil must be a finite timestamp');
    }
    if (route.validUntil <= now) {
      throw new Error('Expired route: quote validity window has elapsed');
    }
  }
  const amountIn = parseAmount(route.amountIn);
  if (amountIn === null || amountIn <= 0n) {
    throw new Error('Invalid route amountIn: expected a positive integer string');
  }

  const quotedOutput = parseAmount(route.amountOut ?? route.expectedOutput);
  if (quotedOutput === null || quotedOutput <= 0n) {
    throw new Error('Invalid route amountOut: expected a positive integer string');
  }

  const expectedOutput = parseAmount(route.expectedAmountOut ?? route.expectedOutput ?? route.amountOut);
  if (expectedOutput === null || expectedOutput <= 0n) {
    throw new Error('Invalid route: expectedOutput must be greater than zero');
  }

  const slippageBps =
    typeof route.slippageBps === 'number' &&
    Number.isInteger(route.slippageBps) &&
    route.slippageBps >= 0 &&
    route.slippageBps <= Number(BPS_DENOMINATOR)
      ? BigInt(route.slippageBps)
      : BigInt(DEFAULT_SLIPPAGE_BPS);

  // Minimum received derived from quoted output and slippage tolerance.
  const minimumReceived = (quotedOutput * (BPS_DENOMINATOR - slippageBps)) / BPS_DENOMINATOR;

  // If the route already specifies amountOutMin, honor the stricter (higher) bound.
  const providedMin = parseAmount(route.amountOutMin);
  if (providedMin === null || providedMin > quotedOutput) {
    throw new Error('Invalid route: amountOutMin must be a valid amount within quoted output');
  }
  const effectiveMinimum = route.amountOut === undefined && route.slippageBps === undefined
    ? providedMin : providedMin > minimumReceived ? providedMin : minimumReceived;

  const estimatedLossBN = expectedOutput > effectiveMinimum ? expectedOutput - effectiveMinimum : 0n;

  const priceImpactBps = calculatePriceImpactBps(expectedOutput, quotedOutput) ?? 0n;
  const priceImpactPercentage = Number(priceImpactBps) / 100;

  // Slippage percentage relative to expected output.
  const slippagePercentage =
    expectedOutput > 0n
      ? Number((estimatedLossBN * BPS_DENOMINATOR) / expectedOutput) / 100
      : 0;

  return {
    slippagePercentage,
    estimatedLoss: estimatedLossBN.toString(),
    expectedOutput: expectedOutput.toString(),
    quotedOutput: quotedOutput.toString(),
    minimumReceived: effectiveMinimum.toString(),
    priceImpactPercentage,
    amounts: {
      principal: amountIn.toString(),
      fees: options?.fees === undefined ? '0' : parseRequiredAmount(options.fees, 'fees').toString(),
      gas: options?.gas === undefined ? '0' : parseRequiredAmount(options.gas, 'gas').toString(),
      minimumReceived: effectiveMinimum.toString(),
      expectedOutput: expectedOutput.toString(),
    },

  };
}

/**
 * Check a route's price impact against a maximum price-impact policy.
 * Returns a structured result instead of throwing so callers can surface reasons.
 */
export function checkPriceImpactPolicy(
  route: Route,
  policy: PriceImpactPolicy,
): PriceImpactCheckResult {
  if (
    !policy ||
    typeof policy.maxPriceImpactBps !== 'number' ||
    !Number.isInteger(policy.maxPriceImpactBps) ||
    policy.maxPriceImpactBps < 0
  ) {
    return {
      allowed: false,
      priceImpactPercentage: 0,
      maxPriceImpactPercentage: 0,
      reason: 'Invalid price impact policy',
    };
  }

  const maxPriceImpactPercentage = policy.maxPriceImpactBps / 100;

  const quotedOutput = parseAmount(route.amountOut);
  if (quotedOutput === null || quotedOutput <= 0n) {
    return {
      allowed: false,
      priceImpactPercentage: 0,
      maxPriceImpactPercentage,
      reason: 'Missing or malformed quoted output',
    };
  }

  const expectedOutput = parseAmount(route.expectedAmountOut) ?? quotedOutput;
  const priceImpactBps = calculatePriceImpactBps(expectedOutput, quotedOutput);
  if (priceImpactBps === null) {
    return {
      allowed: false,
      priceImpactPercentage: 0,
      maxPriceImpactPercentage,
      reason: 'Unable to compute price impact from quote data',
    };
  }

  const priceImpactPercentage = Number(priceImpactBps) / 100;
  const allowed = priceImpactBps <= BigInt(policy.maxPriceImpactBps);

  return {
    allowed,
    priceImpactPercentage,
    maxPriceImpactPercentage,
    reason: allowed
      ? undefined
      : `Price impact ${priceImpactPercentage.toFixed(2)}% exceeds maximum ${maxPriceImpactPercentage.toFixed(2)}%`,
  };
}

/**
 * Format slippage percentage for display (e.g., 0.5%).
 */
export function formatSlippagePercentage(slippagePercentage: number): string {
  return `${slippagePercentage.toFixed(2)}%`;
}

/**
 * Format estimated loss for display (in token units, not wei).
 * Assumes we have decimals info; without it, we just show the raw amount.
 */
export function formatEstimatedLoss(
  estimatedLoss: string,
  decimals = 18,
): string {
  // Convert from wei to token units
  const lossBN = BigInt(estimatedLoss);
  const divisor = BigInt(10 ** decimals);
  const lossInTokens = lossBN / divisor;
  const remainder = lossBN % divisor;
  // Format with fixed decimal places
  const fraction = remainder
    .toString()
    .padStart(decimals, '0')
    .slice(0, decimals);
  return `${lossInTokens}.${fraction}`;
}
