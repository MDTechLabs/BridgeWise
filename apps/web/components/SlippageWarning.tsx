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
  /** Route-level maximum allowed price impact, expressed as a percentage (e.g. 1 = 1%). */
  maxPriceImpact?: number;
  /** Fraction of the policy threshold at which a quote is considered "approaching" the limit. */
  warningRatio?: number;
}

interface PriceImpactAssessment {
  quote: any;
  impact: number | null;
  status: 'ok' | 'approaching' | 'exceeded' | 'unknown';
}

const DEFAULT_MAX_PRICE_IMPACT = 1; // 1%
const DEFAULT_WARNING_RATIO = 0.8;

const parsePriceImpact = (quote: any): number | null => {
  if (!quote || typeof quote !== 'object') {
    return null;
  }
  const raw =
    quote.priceImpact ??
    quote.price_impact ??
    quote.priceImpactPercent ??
    quote.priceImpactPct;
  if (raw === undefined || raw === null) {
    return null;
  }
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  // Normalize fractional impacts (0.01) to percentages (1) when clearly fractional.
  return Math.abs(value) <= 1 && !Number.isInteger(value) ? value * 100 : value;
};

const hasUnsupportedIntermediary = (quote: any): boolean => {
  if (!quote || typeof quote !== 'object') {
    return false;
  }
  if (quote.unsupportedIntermediary === true || quote.unsupported_intermediary === true) {
    return true;
  }
  if (quote.supported === false || quote.isSupported === false) {
    return true;
  }
  const reasons = quote.rejectionReasons ?? quote.rejection_reasons ?? quote.reasons;
  if (Array.isArray(reasons)) {
    return reasons.some((reason) =>
      typeof reason === 'string' && /unsupported|intermediary|unknown token/i.test(reason)
    );
  }
  return false;
};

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
  highSlippageBps = DEFAULT_HIGH_SLIPPAGE_BPS,
  maxPriceImpact = DEFAULT_MAX_PRICE_IMPACT,
  warningRatio = DEFAULT_WARNING_RATIO
}) => {
  if (!lastRefreshed || !Array.isArray(quotes) || quotes.length === 0) {
    return null;
  }

  const timeSinceRefresh = Date.now() - lastRefreshed.getTime();
  const isOutdated = timeSinceRefresh > refreshThreshold;

  const assessments: PriceImpactAssessment[] = quotes.map((quote) => {
    const impact = parsePriceImpact(quote);
    let status: PriceImpactAssessment['status'] = 'unknown';
    if (impact !== null) {
      if (impact > maxPriceImpact) {
        status = 'exceeded';
      } else if (impact >= maxPriceImpact * warningRatio) {
        status = 'approaching';
      } else {
        status = 'ok';
      }
    }
    return { quote, impact, status };
  });

  const exceeded = assessments.filter((a) => a.status === 'exceeded');
  const approaching = assessments.filter((a) => a.status === 'approaching');
  const unsupported = quotes.filter(hasUnsupportedIntermediary);

  const hasPriceImpactIssue = exceeded.length > 0 || approaching.length > 0;
  const hasUnsupportedIssue = unsupported.length > 0;
  const formatImpact = (impact: number | null) =>
    impact === null ? 'unknown' : `${impact.toFixed(2)}%`;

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
    highSlippageQuotes.length > 0 || exceeded.length > 0 || hasUnsupportedIssue;

  const isSafe = !isOutdated && !hasUnsafeQuotes && !hasPriceImpactIssue;

  const containerClasses = isSafe
    ? 'bg-green-50 border border-green-200'
    : hasUnsafeQuotes
    ? 'bg-red-50 border border-red-200'
    : 'bg-yellow-50 border border-yellow-200';

  const headerText = isSafe
    ? 'Quotes are fresh and validated'
    : hasUnsafeQuotes
    ? 'Some quotes are not safe to execute'
    : approaching.length > 0 ? 'Price impact approaching route limit' : 'Quotes may be outdated';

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

      {hasPriceImpactIssue && (
        <div className="mt-3 space-y-1">
          <p className="text-sm text-yellow-700">
            Route maximum price impact policy: {maxPriceImpact.toFixed(2)}%
          </p>
          {exceeded.map((assessment, index) => (
            <p key={`exceeded-${index}`} className="text-sm text-red-700">
              Quote {index + 1}: price impact {formatImpact(assessment.impact)} exceeds the
              maximum of {maxPriceImpact.toFixed(2)}% and will be rejected.
            </p>
          ))}
          {approaching.map((assessment, index) => (
            <p key={`approaching-${index}`} className="text-sm text-yellow-700">
              Quote {index + 1}: price impact {formatImpact(assessment.impact)} is approaching
              the maximum of {maxPriceImpact.toFixed(2)}%.
            </p>
          ))}
        </div>
      )}

      {hasUnsupportedIssue && (
        <div className="mt-3">
          <p className="text-sm text-yellow-700">
            {unsupported.length} quote{unsupported.length === 1 ? '' : 's'} rejected due to
            unsupported intermediary tokens.
          </p>
        </div>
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
