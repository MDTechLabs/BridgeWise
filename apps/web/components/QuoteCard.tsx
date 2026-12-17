import React from 'react';
import { ConfidenceScore, ConfidenceLevel } from './bridge/ConfidenceScore';
import { RouteRiskWarning, FailureRisk } from './bridge/RouteRiskWarning';

// Define quote interface since the import is not available
interface QuoteFees {
  bridge?: number;
  gas?: number;
}

interface NormalizedQuote {
  id: string;
  provider?: string;
  estimatedTime?: string;
  outputAmount?: string;
  outputToken?: string;
  sourceAmount?: string;
  sourceToken?: string;
  sourceChain?: string;
  destinationChain?: string;
  fees?: QuoteFees;
  confidenceScore?: number;
  confidenceLevel?: ConfidenceLevel;
  failureRisk?: FailureRisk;
  riskFactors?: string[];
  /** Minimum amount the user is guaranteed to receive after slippage. */
  minReceivedAmount?: string;
  minimumReceived?: string;
  principalAmount?: string;
  validated?: boolean;
  /** ISO timestamp or epoch ms after which the quote is no longer valid. */
  expiresAt?: string | number;
  /** ISO timestamp or epoch ms when the quote was produced. */
  quotedAt?: string | number;
}

const NATIVE_ASSET_ALIASES = new Set([
  'native',
  'eth',
  'ether',
  '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
]);

const WRAPPED_NATIVE_ALIASES = new Set([
  'weth',
  'wrapped-native',
  'wrappednative',
  'wrapped ether',
  'wrapped ether (weth)',
]);

/**
 * Normalize native-token and wrapped-native asset identifiers into canonical
 * symbols so that quotes from different providers are comparable and
 * displayable consistently. Unknown identifiers are returned trimmed.
 */
export const normalizeAssetIdentifier = (asset?: string): string => {
  if (!asset) return '';
  const trimmed = asset.trim();
  const lower = trimmed.toLowerCase();
  if (NATIVE_ASSET_ALIASES.has(lower)) return 'NATIVE';
  if (WRAPPED_NATIVE_ALIASES.has(lower)) return 'WETH';
  return trimmed;
};

const toTimestamp = (value?: string | number): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
};

const formatRemaining = (ms: number): string => {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) return `${minutes}m ${seconds.toString().padStart(2, '0')}s`;
  return `${seconds}s`;
};

interface QuoteCardProps {
  quote: NormalizedQuote;
  isSelected: boolean;
  onSelect: () => void;
  isRefreshing?: boolean;
}

export const QuoteCard: React.FC<QuoteCardProps> = ({
  quote,
  isSelected,
  onSelect,
  isRefreshing = false
}) => {
  const [now, setNow] = React.useState<number>(() => Date.now());

  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const expiresAtMs = toTimestamp(quote.expiresAt);
  const remainingMs = expiresAtMs !== null ? expiresAtMs - now : null;
  const isExpired = quote.expiresAt != null && (remainingMs === null || remainingMs <= 0);
  const disabled = isExpired || quote.validated === false;
  const isExpiringSoon =
    remainingMs !== null && remainingMs > 0 && remainingMs <= 30_000;

  const bridgeFee = quote.fees?.bridge ?? 0;
  const gasFee = quote.fees?.gas ?? 0;
  const totalFees = bridgeFee + gasFee;
  const principal = quote.principalAmount ?? quote.sourceAmount ?? '0';
  const minReceived = quote.minimumReceived ?? quote.minReceivedAmount ?? quote.outputAmount ?? '0';

  const riskBorderClass =
    !isSelected && quote.failureRisk === 'high'
      ? 'border-red-300 hover:border-red-400'
      : !isSelected && quote.failureRisk === 'medium'
      ? 'border-yellow-300 hover:border-yellow-400'
      : 'border-gray-200 hover:border-gray-300';

  const handleSelect = () => {
    if (disabled || (expiresAtMs !== null && expiresAtMs <= Date.now())) return;
    onSelect();
  };

  return (
    <div
      className={`bg-white rounded-lg border p-6 shadow-sm transition-all duration-200 hover:shadow-md ${
        disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
      } ${
        isSelected
          ? 'border-blue-500 ring-2 ring-blue-200'
          : riskBorderClass
      } ${isRefreshing ? 'opacity-75' : ''}`}
      onClick={handleSelect}
      aria-disabled={disabled}
    >
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center space-x-3">
          <div className="w-10 h-10 bg-gray-100 rounded-full flex items-center justify-center">
            <span className="text-xs font-semibold text-gray-600">
              {quote.sourceChain?.slice(0, 2).toUpperCase()}
            </span>
          </div>
          <div>
            <div className="font-semibold text-gray-900">
              {quote.provider || 'Unknown Provider'}
            </div>
            <div className="text-sm text-gray-500">
              {quote.estimatedTime || '~2 mins'}
            </div>
          </div>
        </div>
        <div className="text-right">
          <div className="text-lg font-bold text-gray-900">
            ${quote.outputAmount || '0.00'}
          </div>
          <div className="text-xs text-gray-500">
            {normalizeAssetIdentifier(quote.outputToken) || 'USDC'}
          </div>
        </div>
      </div>

      {/* Route Details */}
      <div className="space-y-3 mb-4">
        <div className="flex items-center justify-between text-sm">
          <span className="text-gray-600">From:</span>
          <div className="flex items-center space-x-2">
            <span className="font-medium">{quote.sourceAmount || '100'}</span>
            <span className="text-gray-500">{normalizeAssetIdentifier(quote.sourceToken) || 'USDC'}</span>
            <span className="text-gray-400">on</span>
            <span className="font-medium">{quote.sourceChain || 'Ethereum'}</span>
          </div>
        </div>
        
        <div className="flex items-center justify-between text-sm">
          <span className="text-gray-600">To:</span>
          <div className="flex items-center space-x-2">
            <span className="font-medium">{quote.outputAmount || '99.50'}</span>
            <span className="text-gray-500">{normalizeAssetIdentifier(quote.outputToken) || 'USDC'}</span>
            <span className="text-gray-400">on</span>
            <span className="font-medium">{quote.destinationChain || 'Polygon'}</span>
          </div>
        </div>
      </div>

      {/* Fee Breakdown */}
      <div className="border-t border-gray-100 pt-3 space-y-2">
        <div className="flex justify-between text-sm">
          <span className="text-gray-600">Principal</span>
          <span className="font-medium">
            {principal} {normalizeAssetIdentifier(quote.sourceToken) || 'USDC'}
          </span>
        </div>
        <div className="flex justify-between text-sm">
          <span className="text-gray-600">Bridge / Protocol Fee</span>
          <span className="font-medium">${bridgeFee}</span>
        </div>
        <div className="flex justify-between text-sm">
          <span className="text-gray-600">Gas Fee</span>
          <span className="font-medium">${gasFee}</span>
        </div>
        <div className="flex justify-between text-sm font-semibold">
          <span>Total Fees</span>
          <span className="text-blue-600">${totalFees}</span>
        </div>
        <div className="flex justify-between text-sm font-semibold">
          <span>Minimum Received</span>
          <span className="text-green-600">
            {minReceived} {normalizeAssetIdentifier(quote.outputToken) || 'USDC'}
          </span>
        </div>
      </div>

      {/* Quote Validity */}
      {expiresAtMs !== null && (
        <div
          className={`mt-3 rounded-md px-3 py-2 text-xs font-medium ${
            disabled
              ? 'bg-red-50 text-red-700'
              : isExpiringSoon
              ? 'bg-yellow-50 text-yellow-800'
              : 'bg-green-50 text-green-700'
          }`}
        >
          {isExpired
            ? 'Quote expired — refresh to get a new quote'
            : `Quote valid for ${formatRemaining(remainingMs ?? 0)}`}
        </div>
      )}

      {/* Failure Risk Warning */}
      {quote.failureRisk && quote.failureRisk !== 'low' && (
        <div className="mt-3">
          <RouteRiskWarning
            failureRisk={quote.failureRisk}
            riskFactors={quote.riskFactors ?? []}
          />
        </div>
      )}

      {/* Confidence Score */}
      {quote.confidenceScore !== undefined && quote.confidenceLevel && (
        <div className="border-t border-gray-100 pt-3 mt-3">
          <ConfidenceScore
            score={quote.confidenceScore}
            level={quote.confidenceLevel}
          />
        </div>
      )}

      {/* Action Button */}
      <div className="mt-4">
        <button
          disabled={disabled}
          className={`w-full py-2 px-4 rounded-lg font-medium transition-colors ${
            disabled
              ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
              : isSelected
              ? 'bg-blue-600 text-white hover:bg-blue-700'
              : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
          }`}
          onClick={(e) => {
            e.stopPropagation();
            handleSelect();
          }}
        >
          {isExpired ? 'Quote Expired' : quote.validated === false ? 'Unvalidated Quote' : isSelected ? 'Selected' : 'Select Route'}
        </button>
      </div>
    </div>
  );
};
