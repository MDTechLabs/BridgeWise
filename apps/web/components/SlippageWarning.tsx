import React from 'react';

/**
 * Normalized quote shape consumed by the slippage warning.
 * All amounts are expressed as normalized decimal strings (already scaled
 * to token decimals) so the UI never compares raw base units across assets.
 */
export interface ValidatedQuote {
  id: string;
  provider?: string;
  /** Normalized input amount (decimal string, e.g. "1.5") */
  inputAmount: string;
  /** Normalized output amount before fees (decimal string) */
  outputAmount: string;
  /** Normalized minimum received amount after slippage (decimal string) */
  minReceivedAmount: string;
  /** Normalized total fees (decimal string) */
  feeAmount?: string;
  /** Normalized gas estimate (decimal string) */
  gasAmount?: string;
  /** Slippage tolerance in basis points (e.g. 50 = 0.5%) */
  slippageBps?: number;
  /** Whether the quote passed asset-registry / provider validation */
  validated: boolean;
  /** Whether the quote is within its validity window */
  fresh: boolean;
  /** Whether the route has sufficient liquidity */
  hasLiquidity?: boolean;
  /** Optional reason the quote was rejected */
  rejectionReason?: string;
}

interface SlippageWarningProps {
  lastRefreshed: Date | null;
  quotes: ValidatedQuote[];
  refreshThreshold: number;
  onRefresh: () => void;
  /** Slippage threshold in basis points above which a warning is shown */
  highSlippageBps?: number;
}

const DEFAULT_HIGH_SLIPPAGE_BPS = 100; // 1%

const parseAmount = (value: string | undefined): number | null => {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (trimmed === '' || !/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
};

const computeSlippageBps = (quote: ValidatedQuote): number | null => {
  const output = parseAmount(quote.outputAmount);
  const minReceived = parseAmount(quote.minReceivedAmount);
  if (output === null || minReceived === null || output <= 0) return null;
  if (minReceived > output) return null;
  return Math.round(((output - minReceived) / output) * 10000);
};

export const SlippageWarning: React.FC<SlippageWarningProps> = ({
  lastRefreshed,
  quotes,
  refreshThreshold,
  onRefresh,
  highSlippageBps = DEFAULT_HIGH_SLIPPAGE_BPS
}) => {
  if (!lastRefreshed || !Array.isArray(quotes) || quotes.length === 0) {
    return null;
  }

  const timeSinceRefresh = Date.now() - lastRefreshed.getTime();
  const isOutdated = timeSinceRefresh > refreshThreshold;

  const unvalidatedQuotes = quotes.filter((q) => !q.validated);
  const staleQuotes = quotes.filter((q) => q.validated && !q.fresh);
  const lowLiquidityQuotes = quotes.filter(
    (q) => q.validated && q.fresh && q.hasLiquidity === false
  );
  const highSlippageQuotes = quotes.filter((q) => {
    if (!q.validated || !q.fresh || q.hasLiquidity === false) return false;
    const slippage = q.slippageBps ?? computeSlippageBps(q);
    return slippage !== null && slippage > highSlippageBps;
  });

  const hasUnsafeQuotes =
    unvalidatedQuotes.length > 0 ||
    staleQuotes.length > 0 ||
    lowLiquidityQuotes.length > 0 ||
    highSlippageQuotes.length > 0;

  const isSafe = !isOutdated && !hasUnsafeQuotes;

  const containerClasses = isSafe
    ? 'bg-green-50 border border-green-200'
    : hasUnsafeQuotes
    ? 'bg-red-50 border border-red-200'
    : 'bg-yellow-50 border border-yellow-200';

  const headerText = isSafe
    ? 'Quotes are fresh and validated'
    : hasUnsafeQuotes
    ? 'Some quotes are not safe to execute'
    : 'Quotes may be outdated';

  const headerTextClass = isSafe
    ? 'text-green-800'
    : hasUnsafeQuotes
    ? 'text-red-800'
    : 'text-yellow-800';

  const iconColorClass = isSafe
    ? 'text-green-600'
    : hasUnsafeQuotes
    ? 'text-red-600'
    : 'text-yellow-600';

  return (
    <div className={`rounded-lg p-4 mb-4 ${containerClasses}`}>
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-2">
          {isSafe ? (
            <svg className={`w-5 h-5 ${iconColorClass}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4 4-4-4-2-2-4-4 4-4 2 2 4 4m-6-2a2 2 0 00-4 4v2a2 2 0 002 2h2a2 2 0 002-2v-2a2 2 0 00-2-2h-2a2 2 0 00-2 2v2a2 2 0 002 2z" />
            </svg>
          ) : (
            <svg className={`w-5 h-5 ${iconColorClass}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100 4m0-4a2 2 0 110 4" />
            </svg>
          )}
          <span className={`font-medium ${headerTextClass}`}>{headerText}</span>
        </div>

        <div className="text-sm text-gray-600">
          Updated {Math.floor(timeSinceRefresh / 1000)}s ago
        </div>
      </div>

      {hasUnsafeQuotes && (
        <ul className="mt-3 space-y-1 text-sm text-red-700">
          {unvalidatedQuotes.length > 0 && (
            <li>
              {unvalidatedQuotes.length} quote(s) failed asset registry validation
              {unvalidatedQuotes[0]?.rejectionReason
                ? ` (${unvalidatedQuotes[0].rejectionReason})`
                : ''}
              .
            </li>
          )}
          {staleQuotes.length > 0 && (
            <li>{staleQuotes.length} quote(s) are outside their validity window.</li>
          )}
          {lowLiquidityQuotes.length > 0 && (
            <li>{lowLiquidityQuotes.length} quote(s) have insufficient liquidity.</li>
          )}
          {highSlippageQuotes.length > 0 && (
            <li>
              {highSlippageQuotes.length} quote(s) exceed the{' '}
              {(highSlippageBps / 100).toFixed(2)}% slippage threshold.
            </li>
          )}
        </ul>
      )}

      {(isOutdated || hasUnsafeQuotes) && (
        <div className="mt-3 flex items-center justify-between">
          <p
            className={`text-sm ${
              hasUnsafeQuotes ? 'text-red-700' : 'text-yellow-700'
            }`}
          >
            {hasUnsafeQuotes
              ? 'Do not execute unvalidated, stale, low-liquidity or high-slippage quotes. Refresh for latest quotes.'
              : 'Prices may have changed. Refresh for latest quotes.'}
          </p>
          <button
            onClick={onRefresh}
            className={`px-3 py-1 text-white rounded-md transition-colors text-sm font-medium ${
              hasUnsafeQuotes
                ? 'bg-red-600 hover:bg-red-700'
                : 'bg-yellow-600 hover:bg-yellow-700'
            }`}
          >
            Refresh Now
          </button>
        </div>
      )}
    </div>
  );
};
