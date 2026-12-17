export interface RouteIdentity {
  /** Stable, deterministic identifier for the route (chain/token/venue tuple). */
  routeId: string;
  /** Provider or venue that produced the route. */
  provider: string;
  /** Ordered list of hop identifiers (e.g. bridge, swap, relayer). */
  hops: string[];
  /** Chain IDs (numeric) for the source and destination legs. */
  sourceChainId?: number;
  destinationChainId?: number;
  /** Canonical contract targets the route will interact with. */
  contractTargets?: string[];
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
  routeIdentity?: RouteIdentity;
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