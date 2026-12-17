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