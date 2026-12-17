export interface Route {
  fromChainId: number;
  toChainId: number;
  fromTokenAddress: string;
  toTokenAddress: string;
  amountIn: string; // in wei or smallest unit
  amountOutMin: string; // minimum output amount
  expectedOutput?: string; // quote-provided expected output amount (in wei or smallest unit)
  validUntil?: number; // unix timestamp (ms) after which the quote is stale
  // other route details...
}

export interface SlippageEstimate {
  slippagePercentage: number; // slippage as a percentage (e.g., 0.5 for 0.5%)
  estimatedLoss: string; // estimated loss in output token amount (in wei or smallest unit)
  expectedOutput: string; // expected output amount without slippage
  minimumReceived: string; // minimum output amount the user will accept
}

const UINT_STRING_PATTERN = /^\d+$/;

function parseUint(value: string, fieldName: string): bigint {
  if (typeof value !== 'string' || !UINT_STRING_PATTERN.test(value)) {
    throw new Error(`Invalid ${fieldName}: expected a non-negative integer string`);
  }
  return BigInt(value);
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

export interface SlippageEstimate {
  slippagePercentage: number; // slippage as a percentage (e.g., 0.5 for 0.5%)
  estimatedLoss: string; // estimated loss in output token amount (in wei or smallest unit)
  expectedOutput: string; // expected output amount without slippage
  /** Minimum received amount, computed separately from principal/fees/gas. */
  minimumReceived: string;
  /** Breakdown of the estimate so UI can distinguish principal, fees and gas. */
  amounts: RouteAmounts;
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

function parseAmount(value: string, field: string): bigint {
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
 * Calculate slippage for a given route using quote-provided expected output.
 * Rejects malformed or expired route data rather than falling back to a
 * placeholder price assumption.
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

  const amountIn = parseUint(route.amountIn, 'amountIn');
  const amountOutMin = parseUint(route.amountOutMin, 'amountOutMin');

  if (amountIn <= 0n) {
    throw new Error('Invalid route: amountIn must be greater than zero');
  }

  if (route.expectedOutput === undefined) {
    throw new Error('Invalid route: expectedOutput is required from the quote');
  }
  const expectedOutput = parseUint(route.expectedOutput, 'expectedOutput');

  if (expectedOutput <= 0n) {
    throw new Error('Invalid route: expectedOutput must be greater than zero');
  }

  if (amountOutMin > expectedOutput) {
    throw new Error('Invalid route: amountOutMin cannot exceed expectedOutput');
  }

  if (amountOutMin > expectedOutput) {
    throw new InvalidRouteError('amountOutMin cannot exceed expected output');
  }

  // Slippage percentage = ((expectedOutput - amountOutMin) / expectedOutput) * 100
  const slippageBN = ((expectedOutput - amountOutMin) * 100n) / expectedOutput;
  const slippagePercentage = Number(slippageBN) / 100; // Convert to decimal percentage (e.g., 0.5 for 0.5%)

  // Estimated loss in output token amount
  const estimatedLossBN = expectedOutput - amountOutMin;
  const estimatedLoss = estimatedLossBN.toString();

  return {
    slippagePercentage,
    estimatedLoss,
    expectedOutput: expectedOutput.toString(),
    minimumReceived: amountOutMin.toString(),
    amounts: {
      principal: amountIn.toString(),
      fees: options?.fees === undefined ? '0' : parseAmount(options.fees, 'fees').toString(),
      gas: options?.gas === undefined ? '0' : parseAmount(options.gas, 'gas').toString(),
      minimumReceived: amountOutMin.toString(),
      expectedOutput: expectedOutput.toString(),
    },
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
