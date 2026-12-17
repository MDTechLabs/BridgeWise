'use client';

import React from 'react';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FeeBreakdownProps {
  /** Fee charged by the bridge protocol (in token units) */
  bridgeFee: number;
  /** Estimated gas cost (in token units) */
  gasFee: number;
  /** Token symbol, e.g. "USDC" */
  token: string;
  /**
   * Optional principal (amount being bridged, in token units). When provided,
   * the breakdown distinguishes principal from fees and derives the minimum
   * received amount.
   */
  principal?: number;
  /**
   * Optional explicit minimum received amount (in token units). Takes
   * precedence over the value derived from principal, fees and slippage.
   */
  minReceived?: number;
  minimumReceived?: number;
  /**
   * Optional: display fees as USD equivalents alongside token amounts.
   * Pass the USD price of 1 token unit to enable this.
   */
  tokenPriceUsd?: number;
  /**
   * Optional slippage tolerance percentage shown as an informational row.
   */
  slippagePercent?: number;
  /**
   * Optional quote validity window end (epoch ms). When the quote is expired
   * the breakdown is flagged so stale estimates are never presented as final.
   */
  quoteValidUntil?: number;
  quoteExpiresAt?: number;
  /** Loading state — shows skeleton rows */
  isLoading?: boolean;
  /** Additional className for the outer wrapper */
  className?: string;

  // --- End-to-end route component fees (all optional, backward compatible) ---

  /** Swap / DEX fee (in token units) */
  swapFee?: number;
  /** Relayer fee (in token units) */
  relayerFee?: number;
  /** Gas cost on the source chain, in source native units (e.g. ETH) */
  sourceGasFeeNative?: number;
  /** Symbol of the source chain native token, e.g. "ETH" */
  sourceNativeToken?: string;
  /** Gas cost on the destination chain, in destination native units */
  destinationGasFeeNative?: number;
  /** Symbol of the destination chain native token, e.g. "MATIC" */
  destinationNativeToken?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatToken(amount: number, token: string): string {
  return `${amount.toLocaleString('en-US', { maximumFractionDigits: 6 })} ${token}`;
}

function formatUsd(amount: number): string {
  return amount.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
}

/**
 * Canonical native-token identifiers used by the supported asset registry.
 * Native assets are normalized to a single canonical label so that native and
 * wrapped-native representations are never confused in the UI.
 */
const NATIVE_TOKEN_ALIASES: Record<string, string> = {
  ETH: 'ETH',
  NATIVE_ETH: 'ETH',
  WETH: 'WETH',
  WETH9: 'WETH',
  MATIC: 'MATIC',
  POL: 'POL',
  WMATIC: 'WMATIC',
  WPOL: 'WPOL',
  BNB: 'BNB',
  WBNB: 'WBNB',
  AVAX: 'AVAX',
  WAVAX: 'WAVAX',
  SOL: 'SOL',
  WSOL: 'WSOL',
};

/**
 * Normalize a token symbol to its canonical registry identifier.
 * Unknown symbols are returned trimmed and upper-cased so display stays stable.
 */
export function normalizeTokenSymbol(token: string): string {
  const trimmed = (token ?? '').trim();
  if (!trimmed) return 'UNKNOWN';
  const upper = trimmed.toUpperCase();
  return NATIVE_TOKEN_ALIASES[upper] ?? upper;
}

/**
 * Human-readable label distinguishing native vs wrapped-native assets.
 */
export function formatTokenLabel(token: string): string {
  const canonical = normalizeTokenSymbol(token);
  if (canonical.startsWith('W') && NATIVE_TOKEN_ALIASES[canonical.slice(1)]) {
    return `${canonical} (wrapped ${NATIVE_TOKEN_ALIASES[canonical.slice(1)]})`;
  }
  return canonical;
}

function formatValidity(expiresAt: number, now: number): {
  text: string;
  expired: boolean;
} {
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) {
    return { text: 'Quote expired', expired: true };
  }
  const remainingSec = Math.ceil(remainingMs / 1000);
  if (remainingSec < 60) {
    return { text: `Valid for ${remainingSec}s`, expired: false };
  }
  const remainingMin = Math.ceil(remainingSec / 60);
  return { text: `Valid for ${remainingMin}m`, expired: false };
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

function FeeRow({
  label,
  amount,
  token,
  tokenPriceUsd,
  highlight = false,
  sublabel,
}: {
  label: string;
  amount: number;
  token: string;
  tokenPriceUsd?: number;
  highlight?: boolean;
  sublabel?: string;
}) {
  const usdValue = tokenPriceUsd != null ? amount * tokenPriceUsd : null;

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        padding: highlight ? '0.75rem 0 0' : '0.5rem 0',
        borderTop: highlight ? '1px solid rgba(229,231,235,0.12)' : undefined,
        marginTop: highlight ? '0.25rem' : undefined,
      }}
    >
      {/* Left */}
      <div>
        <span
          style={{
            fontSize: highlight ? '0.9rem' : '0.825rem',
            fontWeight: highlight ? 600 : 400,
            color: highlight
              ? 'var(--bw-text-color, #e5e7eb)'
              : 'rgba(229,231,235,0.65)',
          }}
        >
          {label}
        </span>
        {sublabel && (
          <p
            style={{
              margin: '0.15rem 0 0',
              fontSize: '0.7rem',
              color: 'rgba(229,231,235,0.35)',
            }}
          >
            {sublabel}
          </p>
        )}
      </div>

      {/* Right */}
      <div style={{ textAlign: 'right' }}>
        <span
          style={{
            fontSize: highlight ? '0.9rem' : '0.825rem',
            fontWeight: highlight ? 600 : 400,
            color: highlight
              ? 'var(--bw-primary-color, #22c55e)'
              : 'var(--bw-text-color, #e5e7eb)',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {formatToken(amount, token)}
        </span>
        {usdValue != null && (
          <p
            style={{
              margin: '0.15rem 0 0',
              fontSize: '0.7rem',
              color: 'rgba(229,231,235,0.4)',
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            ≈ {formatUsd(usdValue)}
          </p>
        )}
      </div>
    </div>
  );
}

function SkeletonRow() {
  return (
    <div
      style={{
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        padding: '0.5rem 0',
      }}
    >
      <div style={skeletonStyle(120)} />
      <div style={skeletonStyle(80)} />
    </div>
  );
}

const skeletonStyle = (width: number): React.CSSProperties => ({
  height: '0.85rem',
  width,
  borderRadius: '4px',
  background:
    'linear-gradient(90deg, rgba(229,231,235,0.08) 25%, rgba(229,231,235,0.14) 50%, rgba(229,231,235,0.08) 75%)',
  backgroundSize: '200% 100%',
  animation: 'bw-skeleton-shimmer 1.5s infinite',
});

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

/**
 * TransactionFeeBreakdown
 *
 * Displays a clear, itemised breakdown of all fees involved in a bridge
 * transaction: bridge protocol fee, estimated gas, optional slippage info,
 * and the total cost. Designed to slot into any BridgeWise UI surface.
 *
 * Usage:
 *   <TransactionFeeBreakdown
 *     bridgeFee={0.5}
 *     gasFee={0.12}
 *     token="USDC"
 *     tokenPriceUsd={1.0}
 *     slippagePercent={0.3}
 *   />
 */
export function TransactionFeeBreakdown({
  bridgeFee,
  gasFee,
  token,
  principal,
  minReceived,
  minimumReceived,
  tokenPriceUsd,
  slippagePercent,
  quoteValidUntil,
  quoteExpiresAt,
  isLoading = false,
  className,
  swapFee = 0,
  relayerFee = 0,
  sourceGasFeeNative,
  sourceNativeToken,
  destinationGasFeeNative,
  destinationNativeToken,
}: FeeBreakdownProps) {
  const totalFee = bridgeFee + gasFee + swapFee + relayerFee;
  const canonicalToken = normalizeTokenSymbol(token);
  const tokenLabel = formatTokenLabel(token);
  const expiresAt = quoteValidUntil ?? quoteExpiresAt;
  const validity = expiresAt != null ? formatValidity(expiresAt, Date.now()) : null;

  const isExpired = expiresAt != null && expiresAt <= Date.now();

  // Minimum received: explicit value wins, otherwise derive from principal
  // minus fees and slippage tolerance. Never negative.
  const derivedMinReceived =
    principal != null
      ? Math.max(
          0,
          principal -
            totalFee -
            (slippagePercent != null ? (principal * slippagePercent) / 100 : 0),
        )
      : undefined;
  const effectiveMinReceived = minReceived ?? minimumReceived ?? derivedMinReceived;

  return (
    <>
      {/* Keyframe injection — one-time, idempotent */}
      <style>{`
        @keyframes bw-skeleton-shimmer {
          0%   { background-position: 200% 0; }
          100% { background-position: -200% 0; }
        }
      `}</style>

      <div
        className={className}
        style={{
          borderRadius: 'var(--bw-border-radius, 12px)',
          border: '1px solid rgba(229,231,235,0.1)',
          background: 'rgba(229,231,235,0.03)',
          padding: '1rem 1.25rem',
          fontFamily: 'var(--bw-font-family, system-ui, sans-serif)',
        }}
      >
        {/* Header */}
        <p
          style={{
            margin: '0 0 0.75rem',
            fontSize: '0.75rem',
            fontWeight: 600,
            letterSpacing: '0.06em',
            textTransform: 'uppercase',
            color: 'rgba(229,231,235,0.4)',
          }}
        >
          Fee Breakdown
        </p>

        {isExpired && (
          <p
            role="alert"
            style={{
              margin: '0 0 0.75rem',
              fontSize: '0.75rem',
              color: 'rgb(251,191,36)',
            }}
          >
            This quote has expired. Refresh to get a current estimate before
            executing.
          </p>
        )}

        {isLoading ? (
          <>
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
          </>
        ) : (
          <>
            {principal != null && (
              <FeeRow
                label="Principal"
                sublabel={`Amount bridged (${tokenLabel})`}
                amount={principal}
                token={canonicalToken}
                tokenPriceUsd={tokenPriceUsd}
              />
            )}

            <FeeRow
              label="Bridge fee"
              sublabel="Charged by the bridge protocol"
              amount={bridgeFee}
              token={canonicalToken}
              tokenPriceUsd={tokenPriceUsd}
            />

            {swapFee > 0 && (
              <FeeRow
                label="Swap / DEX fee"
                sublabel="Liquidity provider fee"
                amount={swapFee}
                token={token}
                tokenPriceUsd={tokenPriceUsd}
              />
            )}

            {relayerFee > 0 && (
              <FeeRow
                label="Relayer fee"
                sublabel="Destination execution relayer"
                amount={relayerFee}
                token={token}
                tokenPriceUsd={tokenPriceUsd}
              />
            )}

            <FeeRow
              label="Estimated gas"
              sublabel="Network execution cost"
              amount={gasFee}
              token={canonicalToken}
              tokenPriceUsd={tokenPriceUsd}
            />

            {sourceGasFeeNative != null && (
              <FeeRow
                label="Source gas"
                sublabel="Source chain native units"
                amount={sourceGasFeeNative}
                token={sourceNativeToken ?? 'native'}
              />
            )}

            {destinationGasFeeNative != null && (
              <FeeRow
                label="Destination gas"
                sublabel="Destination chain native units"
                amount={destinationGasFeeNative}
                token={destinationNativeToken ?? 'native'}
              />
            )}

            {slippagePercent != null && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  padding: '0.5rem 0',
                }}
              >
                <span
                  style={{
                    fontSize: '0.825rem',
                    color: 'rgba(229,231,235,0.65)',
                  }}
                >
                  Max slippage
                </span>
                <span
                  style={{
                    fontSize: '0.825rem',
                    color:
                      slippagePercent > 1
                        ? 'rgb(251,191,36)'
                        : 'rgba(229,231,235,0.8)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {slippagePercent.toFixed(2)}%
                </span>
              </div>
            )}

            {validity != null && (
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  padding: '0.5rem 0',
                }}
              >
                <span
                  style={{
                    fontSize: '0.825rem',
                    color: 'rgba(229,231,235,0.65)',
                  }}
                >
                  Quote validity
                </span>
                <span
                  style={{
                    fontSize: '0.825rem',
                    color: validity.expired
                      ? 'rgb(248,113,113)'
                      : 'rgba(229,231,235,0.8)',
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {validity.text}
                </span>
              </div>
            )}

            {/* Total */}
            <FeeRow
              label="Total fees"
              amount={totalFee}
              token={canonicalToken}
              tokenPriceUsd={tokenPriceUsd}
              highlight
            />

            {effectiveMinReceived != null && (
              <FeeRow
                label="Minimum received"
                sublabel="After fees and max slippage"
                amount={effectiveMinReceived}
                token={canonicalToken}
                tokenPriceUsd={tokenPriceUsd}
              />
            )}
          </>
        )}
      </div>
    </>
  );
}

export default TransactionFeeBreakdown;
