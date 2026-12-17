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
 * Calculate slippage for a given route using quote-provided expected output.
 * Rejects malformed or expired route data rather than falling back to a
 * placeholder price assumption.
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
