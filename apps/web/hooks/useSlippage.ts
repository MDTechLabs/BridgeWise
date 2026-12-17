import { useMemo } from 'react';

export interface SlippageRoute {
  inputAmount: string;
  outputAmount: string;
  expectedOutput: string;
  liquidityUSD?: number;
  /** Asset identifier for the input leg (native or wrapped-native). */
  inputAsset?: string;
  /** Asset identifier for the output leg (native or wrapped-native). */
  outputAsset?: string;
  /** Decimal precision of the input asset. */
  inputDecimals?: number;
  /** Decimal precision of the output asset. */
  outputDecimals?: number;
  /** Principal amount before fees, in output asset units. */
  principalAmount?: string;
  /** Total fees, in output asset units. */
  feesAmount?: string;
  /** Estimated gas cost, in output asset units. */
  gasAmount?: string;
}

export interface SlippageResult {
  slippagePercent: number;
  minimumReceived: string;
  isHighSlippage: boolean;
  isLowLiquidity: boolean;
  hasWarning: boolean;
  /** Normalized input asset identifier. */
  inputAsset: string | null;
  /** Normalized output asset identifier. */
  outputAsset: string | null;
  /** Principal amount before fees, in output asset units. */
  principalAmount: string;
  /** Total fees, in output asset units. */
  feesAmount: string;
  /** Estimated gas cost, in output asset units. */
  gasAmount: string;
  /** True when the route input was malformed or unsupported. */
  isInvalid: boolean;
}

export const SLIPPAGE_WARNING_THRESHOLD = 1; // 1%
export const LOW_LIQUIDITY_THRESHOLD_USD = 10_000; // $10,000

const MAX_DECIMALS = 36;

/** Native-token sentinel identifiers used across providers. */
const NATIVE_SENTINELS = new Set([
  'native',
  'eth',
  'ether',
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  '0x0000000000000000000000000000000000000000',
]);

/**
 * Normalize a native-token or wrapped-native asset identifier.
 * Returns a lowercase, trimmed identifier, or null when the input is
 * malformed or not a recognized native/wrapped-native asset.
 */
export function normalizeAssetIdentifier(
  asset: string | null | undefined,
): string | null {
  if (typeof asset !== 'string') return null;
  const trimmed = asset.trim().toLowerCase();
  if (!trimmed) return null;

  if (NATIVE_SENTINELS.has(trimmed)) {
    return 'native';
  }

  // Wrapped-native identifiers (e.g. weth, wmatic, wrapped-eth, weth9).
  if (/^w(rapped)?[-_]?[a-z0-9]{2,}$/.test(trimmed)) {
    return trimmed.replace(/^wrapped[-_]?/, 'w').replace(/[-_]/g, '');
  }

  // ERC-20 style addresses are accepted as-is when well-formed.
  if (/^0x[0-9a-f]{40}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

function parseAmount(value: string | undefined): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  // Reject scientific notation, hex, and non-numeric characters.
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function isValidDecimals(decimals: number | undefined): decimals is number {
  return (
    typeof decimals === 'number' &&
    Number.isInteger(decimals) &&
    decimals >= 0 &&
    decimals <= MAX_DECIMALS
  );
}

function formatAmount(value: number, decimals: number): string {
  const safeDecimals = Math.min(Math.max(decimals, 0), MAX_DECIMALS);
  return value.toFixed(safeDecimals);
}

export function useSlippage(
  route: SlippageRoute | null | undefined,
  transferAmount: string,
  warningThreshold: number = SLIPPAGE_WARNING_THRESHOLD,
  lowLiquidityThreshold: number = LOW_LIQUIDITY_THRESHOLD_USD,
): SlippageResult {
  return useMemo(() => {
    const defaultResult: SlippageResult = {
      slippagePercent: 0,
      minimumReceived: '0',
      isHighSlippage: false,
      isLowLiquidity: false,
      hasWarning: false,
      inputAsset: null,
      outputAsset: null,
      principalAmount: '0',
      feesAmount: '0',
      gasAmount: '0',
      isInvalid: false,
    };

    if (!route) {
      return defaultResult;
    }

    const inputAsset = normalizeAssetIdentifier(route.inputAsset);
    const outputAsset = normalizeAssetIdentifier(route.outputAsset);

    // Reject routes with malformed or unsupported asset identifiers.
    if (
      (route.inputAsset !== undefined && inputAsset === null) ||
      (route.outputAsset !== undefined && outputAsset === null)
    ) {
      return { ...defaultResult, isInvalid: true };
    }

    const inputDecimals = isValidDecimals(route.inputDecimals)
      ? route.inputDecimals
      : 18;
    const outputDecimals = isValidDecimals(route.outputDecimals)
      ? route.outputDecimals
      : 18;

    const transfer = parseAmount(transferAmount);
    if (transfer === null || transfer <= 0) {
      return { ...defaultResult, inputAsset, outputAsset };
    }

    const expected = parseAmount(route.expectedOutput);
    const actual = parseAmount(route.outputAmount);
    const inputAmount = parseAmount(route.inputAmount);

    if (
      expected === null ||
      actual === null ||
      expected <= 0 ||
      inputAmount === null ||
      inputAmount <= 0
    ) {
      return { ...defaultResult, inputAsset, outputAsset, isInvalid: true };
    }

    const principal = parseAmount(route.principalAmount) ?? expected;
    const fees = parseAmount(route.feesAmount) ?? 0;
    const gas = parseAmount(route.gasAmount) ?? 0;

    const slippagePercent = ((expected - actual) / expected) * 100;
    const minimumReceived = formatAmount(actual, outputDecimals);

    const isHighSlippage = slippagePercent > warningThreshold;
    const isLowLiquidity =
      route.liquidityUSD !== undefined &&
      Number.isFinite(route.liquidityUSD) &&
      route.liquidityUSD < lowLiquidityThreshold;

    return {
      slippagePercent: Math.max(0, slippagePercent),
      minimumReceived,
      isHighSlippage,
      isLowLiquidity,
      hasWarning: isHighSlippage || isLowLiquidity,
      inputAsset,
      outputAsset,
      principalAmount: formatAmount(principal, outputDecimals),
      feesAmount: formatAmount(fees, outputDecimals),
      gasAmount: formatAmount(gas, outputDecimals),
      isInvalid: false,
    };
  }, [route, transferAmount, warningThreshold, lowLiquidityThreshold]);
}
