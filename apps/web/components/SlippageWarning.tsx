import React from 'react';

interface SlippageWarningProps {
  lastRefreshed: Date | null;
  quotes: any[];
  refreshThreshold: number;
  onRefresh: () => void;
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

export const SlippageWarning: React.FC<SlippageWarningProps> = ({
  lastRefreshed,
  quotes,
  refreshThreshold,
  onRefresh,
  maxPriceImpact = DEFAULT_MAX_PRICE_IMPACT,
  warningRatio = DEFAULT_WARNING_RATIO
}) => {
  if (!lastRefreshed || quotes.length === 0) {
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
  const isWarning = isOutdated || hasPriceImpactIssue || hasUnsupportedIssue;

  const formatImpact = (impact: number | null) =>
    impact === null ? 'unknown' : `${impact.toFixed(2)}%`;

  return (
    <div className={`rounded-lg p-4 mb-4 ${
      isWarning
        ? 'bg-yellow-50 border border-yellow-200' 
        : 'bg-green-50 border border-green-200'
    }`}>
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-2">
          {isWarning ? (
            <>
              <svg className="w-5 h-5 text-yellow-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4a2 2 0 100 4m0-4a2 2 0 110 4m-6 8a2 2 0 100 4m0-4a2 2 0 110 4" />
              </svg>
              <span className="text-yellow-800 font-medium">
                {isOutdated
                  ? 'Quotes may be outdated'
                  : exceeded.length > 0
                    ? 'Price impact exceeds route policy'
                    : approaching.length > 0
                      ? 'Price impact approaching route limit'
                      : 'Quotes rejected due to unsupported intermediary tokens'}
              </span>
            </>
          ) : (
            <>
              <svg className="w-5 h-5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4 4-4-4-2-2-4-4 4-4 2 2 4 4m-6-2a2 2 0 00-4 4v2a2 2 0 002 2h2a2 2 0 002-2v-2a2 2 0 00-2-2h-2a2 2 0 00-2 2v2a2 2 0 002 2z" />
              </svg>
              <span className="text-green-800 font-medium">
                Quotes are fresh
              </span>
            </>
          )}
        </div>
        
        <div className="text-sm text-gray-600">
          Updated {Math.floor(timeSinceRefresh / 1000)}s ago
        </div>
      </div>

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
      
      {isOutdated && (
        <div className="mt-3 flex items-center justify-between">
          <p className="text-sm text-yellow-700">
            Prices may have changed. Refresh for latest quotes.
          </p>
          <button
            onClick={onRefresh}
            className="px-3 py-1 bg-yellow-600 text-white rounded-md hover:bg-yellow-700 transition-colors text-sm font-medium"
          >
            Refresh Now
          </button>
        </div>
      )}
    </div>
  );
};
