/**
 * Canonical asset identifier.
 *
 * Native tokens are normalized to a single sentinel address per chain
 * (see `NATIVE_TOKEN_ADDRESS`) so that "ETH", "native", and the zero address
 * all resolve to the same identifier. Wrapped-native tokens keep their real
 * contract address and are flagged via `isWrappedNative` so callers can
 * distinguish them from the underlying native asset.
 */
export interface AssetIdentifier {
  chainId: number;
  /** Lowercased contract address, or NATIVE_TOKEN_ADDRESS for native assets. */
  address: string;
  symbol: string;
  decimals: number;
  /** True when this asset is the chain's native gas token. */
  isNative: boolean;
  /** True when this asset is the wrapped form of the chain's native token. */
  isWrappedNative: boolean;
}

/** Sentinel address used to represent a chain's native token. */
export const NATIVE_TOKEN_ADDRESS = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

/** A single hop in a route, validated against the supported asset registry. */
export interface RouteHop {
  chainId: number;
  /** Bridge / protocol performing this hop. */
  protocol: string;
  sourceAsset: AssetIdentifier;
  destinationAsset: AssetIdentifier;
  /** Contract the user (or relayer) must approve/interact with for this hop. */
  targetContract: string;
}

/**
 * Stable identity for a route. Two quotes with the same `routeId` are
 * considered comparable for snapshot/regression purposes.
 */
export interface RouteIdentity {
  routeId: string;
  hops: RouteHop[] | string[];
  provider?: string;
  contractTargets?: string[];
  sourceChainId?: number;
  destinationChainId?: number;
  sourceAsset?: AssetIdentifier;
  destinationAsset?: AssetIdentifier;
}

/**
 * Explicit decomposition of a quote's amounts so the UI can distinguish
 * principal, fees, gas and the guaranteed minimum received amount.
 * All amounts are decimal strings in the smallest unit of their asset.
 */
export interface QuoteAmountBreakdown {
  /** Amount the user sends (principal). */
  principal: string;
  /** Total fees charged by the bridge/protocol. */
  totalFees: string;
  /** Portion of fees attributable to network/gas costs. */
  gas: string;
  /** Portion of fees attributable to the bridge protocol. */
  bridgeFee: string;
  /** Portion of fees attributable to network fees (non-gas). */
  networkFee: string;
  /** Gross output before slippage protection. */
  grossOutput: string;
  /** Minimum amount the user is guaranteed to receive after slippage. */
  minimumReceived: string;
  /** Slippage tolerance applied, in basis points (e.g. 50 = 0.5%). */
  slippageBps: number;
  /** Asset the amounts are denominated in (output asset for output fields). */
  outputAsset: AssetIdentifier;
}

/**
 * Bounded validity window for a quote. Quotes outside this window must be
 * treated as stale and re-fetched before execution.
 */
export interface QuoteValidityWindow {
  /** Unix ms timestamp when the quote was produced. */
  issuedAt: number;
  /** Unix ms timestamp after which the quote is stale. */
  expiresAt: number;
  /** Maximum age in ms the quote may be used for execution. */
  maxAgeMs: number;
}

export interface RouteValidityWindow {
  /** Unix epoch ms when the quote was produced. */
  issuedAt: number;
  /** Unix epoch ms after which the quote must not be executed. */
  validUntil: number;
  /** Optional block number the quote was computed against. */
  blockNumber?: number;
}

export interface FeeBreakdown {
  /** Bridge protocol fee. */
  bridge: string;
  /** DEX/swap fee, if the route includes a swap. */
  swap?: string;
  /** Relayer or solver fee. */
  relayer?: string;
  /** Estimated gas cost expressed in the fee currency. */
  gas: string;
  /** Network/base fee component (legacy field, kept for compatibility). */
  network?: string;
  /** Total of all fee components. */
  total?: string;
  /** Currency/unit for the breakdown amounts. */
  currency?: string;
}

export interface GasEstimate {
  /** Gas units estimated on the source chain. */
  sourceGasUnits?: string;
  /** Gas cost in the source chain's native unit (e.g. ETH, MATIC). */
  sourceNative: string;
  /** Native unit symbol for the source chain. */
  sourceNativeSymbol?: string;
  /** Gas cost in the destination chain's native unit. */
  destinationNative?: string;
  /** Native unit symbol for the destination chain. */
  destinationNativeSymbol?: string;
  /** Optional USD-equivalent estimate for display only. */
  usdEstimate?: string;
}

export interface PriceImpact {
  /** Price impact as a percentage (0-100). */
  percentage: number;
  /** Absolute price impact in input units, if available. */
  amount?: string;
  /** Policy limit that was applied when evaluating this route. */
  maxAllowedPercentage?: number;
}

export interface RoutePolicyDecision {
  /** Whether the route passed all route-level policies. */
  allowed: boolean;
  /** Human-readable reason when the route was rejected or downgraded. */
  rejectionReason?: string;
  /** Machine-readable policy codes that failed (e.g. MAX_PRICE_IMPACT). */
  failedPolicies?: string[];
  /** Policy version/identifier used for the decision. */
  policyVersion?: string;
}

export interface NormalizedQuote {
  id: string;
  bridgeName: string;
  sourceChain: string;
  destinationChain: string;
  sourceToken: string;
  destinationToken: string;
  inputAmount: string;
  outputAmount: string;
  /** Canonical asset identifiers for source and destination. */
  sourceAsset: AssetIdentifier;
  destinationAsset: AssetIdentifier;
  /** Stable route identity including validated hops. */
  routeIdentity?: RouteIdentity;
  /** Explicit decomposition of principal, fees, gas and minimum received. */
  amounts: QuoteAmountBreakdown;
  /** Bounded validity window for this quote. */
  validity: QuoteValidityWindow;
  fee: {
    amount: string;
    currency: string;
    breakdown?: {
      network: string;
      bridge: string;
      gas: string;
    };
  };
  slippage: number;
  estimatedTime: number; // in seconds
  liquidity: {
    available: string;
    total: string;
    percentage: number;
  };
  route: string[];
  reliability: number; // 0-100
  confidenceScore: number; // 0-100, derived from fees + slippage + success rate
  confidenceLevel: 'high' | 'medium' | 'low';
  failureRisk: 'high' | 'medium' | 'low';
  riskFactors: string[]; // human-readable reasons driving the risk level
  timestamp: number;
  expiresAt: number;

  // --- Route identity, validity and explainability (optional for backward compatibility) ---
  validityWindow?: RouteValidityWindow;
  /** Principal amount sent by the user, excluding fees. */
  principal?: string;
  /** End-to-end fee breakdown across all route components. */
  feeBreakdown?: FeeBreakdown;
  /** Gas cost estimates in source and destination native units. */
  gasEstimate?: GasEstimate;
  /** Price impact for the route. */
  priceImpact?: PriceImpact;
  /** Minimum amount the user is guaranteed to receive after slippage. */
  minimumReceived?: string;
  /** Route-level policy evaluation result. */
  policyDecision?: RoutePolicyDecision;
  /** Stable identity of the route this quote was produced for. */
  routeId: string;
  /** When the quote was issued (ms since epoch). */
  issuedAt: number;
  /** Explicit, display-ready estimate breakdown. */
  estimate: QuoteEstimate;
}

export interface QuoteEstimate {
  /** Principal amount sent by the user, in source token units. */
  principal: string;
  /** Bridge/provider fee, in source token units. */
  bridgeFee: string;
  /** Estimated gas cost, in source token units. */
  gasFee: string;
  /** Slippage applied to the output, in source token units. */
  slippage: string;
  /** Minimum amount the user is guaranteed to receive, in destination token units. */
  minimumReceived: string;
  /** Total fees (bridge + gas) in source token units. */
  totalFees: string;
  /** Units for the source-side amounts (principal, bridgeFee, gasFee, slippage, totalFees). */
  sourceToken: string;
  /** Units for the destination-side amount (minimumReceived). */
  destinationToken: string;
}

/**
 * Serializable snapshot of a quote comparison used for regression testing.
 * Captures the decision inputs and normalized outputs without secrets.
 */
export interface QuoteComparisonSnapshot {
  /** Schema version for forward/backward compatibility. */
  version: number;
  /** Deterministic identifier for the comparison scenario. */
  scenarioId: string;
  /** Input parameters that produced the quotes (no secrets). */
  inputs: {
    sourceChainId: number;
    destinationChainId: number;
    sourceAsset: AssetIdentifier;
    destinationAsset: AssetIdentifier;
    inputAmount: string;
    slippageBps: number;
  };
  /** Captured quotes, ordered deterministically by routeId. */
  quotes: Array<{
    routeId: string;
    bridgeName: string;
    amounts: QuoteAmountBreakdown;
    validity: QuoteValidityWindow;
    estimatedTime: number;
    reliability: number;
    confidenceScore: number;
    confidenceLevel: 'high' | 'medium' | 'low';
    failureRisk: 'high' | 'medium' | 'low';
    riskFactors: string[];
  }>;
  /** Route selected by the router, or null when no safe route exists. */
  selectedRouteId: string | null;
  /** Reason the selection was made (or rejected). */
  decisionReason: string;
  /** Unix ms timestamp when the snapshot was captured. */
  capturedAt: number;
}

export interface QuoteRefreshConfig {
  fetchTimeoutMs?: number;
  quoteTtlMs?: number;
  maxQuoteAgeMs?: number;
  supportedIntermediaryTokens?: string[];
  intervalMs?: number; // default 15 seconds
  autoRefresh?: boolean; // enable/disable auto-refresh
  maxRetries?: number; // maximum retry attempts
  retryDelayMs?: number; // delay between retries
  onRefresh?: (quotes: NormalizedQuote[]) => void;
  onError?: (error: Error) => void;
  onRefreshStart?: () => void;
  onRefreshEnd?: () => void;
}

export interface RefreshState {
  isRefreshing: boolean;
  lastRefreshed: Date | null;
  error: Error | null;
  retryCount: number;
  quotes: NormalizedQuote[];
}

export interface RefreshTrigger {
  type: 'interval' | 'manual' | 'parameter-change';
  timestamp: number;
  params?: Record<string, any>;
}
