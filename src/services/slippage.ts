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
export function calculateSlippage(route: Route, now: number = Date.now()): SlippageEstimate {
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
