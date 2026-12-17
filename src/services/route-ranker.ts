import { calculateStellarNetworkScore, StellarNetworkMetrics } from '../scoring/routes/stellar';
import { stellarRouteHealthMonitor } from '../monitoring/routes/stellar';

export interface BridgeRoute {
  id: string;
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  amount: string;
  fee: {
    amount: string;
    token: string;
    usdValue?: number;
  };
  estimatedTime: number; // in minutes
  successRate: number; // 0-1
  provider: string;
  gasEstimate?: {
    amount: string;
    token: string;
    usdValue?: number;
  };
  /** Gas cost estimate on the source chain, expressed in the source chain native unit. */
  sourceGasEstimate?: {
    amount: string;
    token: string;
    usdValue?: number;
  };
  /** Gas cost estimate on the destination chain, expressed in the destination chain native unit. */
  destinationGasEstimate?: {
    amount: string;
    token: string;
    usdValue?: number;
  };
  /** End-to-end fee breakdown across all route components. */
  feeBreakdown?: {
    /** Principal amount being bridged (input units). */
    principal: string;
    /** Bridge/provider fee. */
    bridgeFee: string;
    /** Protocol fee, if any. */
    protocolFee?: string;
    /** Gas cost on the source chain. */
    sourceGas: string;
    /** Gas cost on the destination chain. */
    destinationGas: string;
    /** Total fees including gas, in fee token units. */
    totalFees: string;
    /** Minimum amount received after slippage and fees. */
    minimumReceived: string;
    /** Token/unit the breakdown values are denominated in. */
    token: string;
  };
  slippage?: number; // percentage
  /** Price impact of executing this route, as a percentage. */
  priceImpact?: number;
  minAmount?: string;
  maxAmount?: string;
  requiresApproval?: boolean;
  confidence?: number; // 0-1, how confident we are in this estimate
  networkMetrics?: StellarNetworkMetrics;
  /** Optional multi-hop path; when present every hop is validated. */
  hops?: BridgeRouteHop[];
  /** ISO timestamp after which the quote must not be used. */
  quoteExpiresAt?: string;
  /** Whether this route was produced by a fallback provider path. */
  isFallback?: boolean;
  /** Whether the fallback path was validated against the registry. */
  fallbackValidated?: boolean;
  /** Available liquidity for the route in the input asset's base units. */
  availableLiquidity?: string;
  /** ISO timestamp or epoch ms after which the quote is no longer valid. */
  expiresAt?: string | number;
  /** ISO timestamp or epoch ms when the quote was produced. */
  quotedAt?: string | number;
  /** Whether the provider response passed validation against the chain/asset registry. */
  validated?: boolean;
  /** Chain ID the quote was produced for; revalidated at execution time. */
  chainId?: number | string;
  /** Contract target the route would execute against. */
  contractTarget?: string;
  /** Whether the provider quote is stale/expired. */
  stale?: boolean;
  /** Whether the provider failed or timed out while producing this quote. */
  providerFailed?: boolean;
  /** Estimated destination output before fees/slippage. */
  estimatedOutputAmount?: string;
  /** Guaranteed destination output after fees/slippage. */
  minimumOutputAmount?: string;
  /** Slippage tolerance in basis points. */
  slippageBps?: number;
}

export interface BridgeRouteHop {
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  /** Optional contract target for this hop. */
  target?: string;
  /** Optional provider identifier for this hop. */
  provider?: string;
  /** Optional liquidity available for this hop. */
  availableLiquidity?: string;
}

export interface SupportedAsset {
  chain: string;
  /** Canonical symbol, e.g. "XLM" or "USDC". */
  symbol: string;
  /** Optional contract/issuer address for the asset. */
  address?: string;
  /** Whether this asset is the chain's native token. */
  isNative?: boolean;
  /** Canonical wrapped-native symbol, if this asset wraps the native token. */
  wrappedNativeOf?: string;
  /** Minimum liquidity required to consider a route viable. */
  minLiquidity?: string;
}

export interface SupportedAssetRegistry {
  isChainSupported(chain: string): boolean;
  getAsset(chain: string, token: string): SupportedAsset | undefined;
  normalizeToken(chain: string, token: string): string | undefined;
}

export interface RouteValidationResult {
  valid: boolean;
  reasons: string[];
  normalizedFromToken?: string;
  normalizedToToken?: string;
  normalizedHops?: BridgeRouteHop[];
}

export type ProviderCircuitState = 'closed' | 'open' | 'half-open';

export interface ProviderHealth {
  state: ProviderCircuitState;
  /** Whether a recovery probe has succeeded recently. */
  probeSucceeded?: boolean;
  /** ISO timestamp or epoch ms of the last successful recovery probe. */
  lastProbeAt?: string | number;
  /** Number of consecutive failures observed. */
  consecutiveFailures?: number;
  /** Whether the provider is currently considered healthy enough to route through. */
  healthy?: boolean;
}

export interface RouteDecisionTelemetry {
  timestamp: string;
  criteria: {
    feeWeight: number;
    speedWeight: number;
    reliabilityWeight: number;
    confidenceWeight: number;
    networkWeight: number;
    maxSlippage?: number;
    maxTime?: number;
    minSuccessRate?: number;
    excludedProviderCount: number;
  };
  inputs: Array<{
    routeId: string;
    provider: string;
    fromChain: string;
    toChain: string;
    fromToken: string;
    toToken: string;
    amount: string;
    feeAmount: string;
    feeToken: string;
    feeUsdValue?: number;
    gasAmount?: string;
    gasToken?: string;
    gasUsdValue?: number;
    estimatedTime: number;
    successRate: number;
    slippage?: number;
    minAmount?: string;
    confidence?: number;
    expiresAt?: string;
    validated?: boolean;
    providerHealth?: ProviderHealth;
  }>;
  outcomes: Array<{
    routeId: string;
    provider: string;
    rank: number;
    score: number;
    recommendation: RankedRoute['recommendation'];
    excluded: boolean;
    exclusionReason?: string;
  }>;
}

export type RouteTelemetrySink = (event: RouteDecisionTelemetry) => void;

export interface RankingCriteria {
  feeWeight: number; // 0-1, importance of low fees
  speedWeight: number; // 0-1, importance of fast execution
  reliabilityWeight: number; // 0-1, importance of high success rate
  confidenceWeight: number; // 0-1, importance of confident estimates
  networkWeight: number; // 0-1, importance of real-time network conditions
  maxSlippage?: number; // maximum acceptable slippage percentage
  /** Maximum acceptable price impact percentage for a route. */
  maxPriceImpact?: number;
  maxTime?: number; // maximum acceptable time in minutes
  minSuccessRate?: number; // minimum acceptable success rate
  excludeProviders?: string[]; // providers to exclude
  /** When true, routes exceeding maxPriceImpact are flagged instead of rejected. */
  flagPriceImpactViolations?: boolean;
}

export interface PriceImpactPolicyDecision {
  status: 'accepted' | 'flagged' | 'rejected';
  reason?: string;
  priceImpact?: number;
  maxPriceImpact?: number;
}

export interface RankedRoute extends BridgeRoute {
  rank: number;
  score: number;
  breakdown: {
    feeScore: number;
    speedScore: number;
    reliabilityScore: number;
    confidenceScore: number;
    networkScore: number;
  };
  recommendation: 'best' | 'good' | 'acceptable' | 'risky';
  /** Route-level maximum price impact policy decision. */
  priceImpactPolicy: PriceImpactPolicyDecision;
}

export class RouteRanker {
  private static instance: RouteRanker;
  private defaultCriteria: RankingCriteria = {
    feeWeight: 0.25,
    speedWeight: 0.25,
    reliabilityWeight: 0.25,
    confidenceWeight: 0.15,
    networkWeight: 0.1,
    maxSlippage: 5.0, // 5%
    maxPriceImpact: 3.0, // 3%
    maxTime: 60, // 1 hour
    minSuccessRate: 0.8, // 80%
    flagPriceImpactViolations: false,
  };

  private providerHealth: Map<string, ProviderHealth> = new Map();
  private telemetrySink?: RouteTelemetrySink;

  private registry?: SupportedAssetRegistry;

  private constructor() {}

  configure(options: { registry: SupportedAssetRegistry }): void {
    this.registry = options.registry;
  }

  /**
   * Validate a route and every hop against the supported chain/asset registry.
   * Rejects stale quotes, malformed provider responses, low-liquidity routes,
   * and unvalidated fallback routes.
   */
  validateRoute(route: BridgeRoute): RouteValidationResult {
    const reasons: string[] = [];

    if (!route || typeof route !== 'object') {
      return { valid: false, reasons: ['malformed_route'] };
    }

    if (!route.id || typeof route.id !== 'string') {
      reasons.push('missing_route_id');
    }
    if (!route.provider || typeof route.provider !== 'string') {
      reasons.push('missing_provider');
    }
    if (!this.isPositiveAmount(route.amount)) {
      reasons.push('malformed_amount');
    }
    if (!route.fee || !this.isNonNegativeAmount(route.fee.amount)) {
      reasons.push('malformed_fee');
    }
    if (typeof route.estimatedTime !== 'number' || !Number.isFinite(route.estimatedTime) || route.estimatedTime < 0) {
      reasons.push('malformed_estimated_time');
    }
    if (typeof route.successRate !== 'number' || !Number.isFinite(route.successRate) || route.successRate < 0 || route.successRate > 1) {
      reasons.push('malformed_success_rate');
    }

    // Stale quote check.
    if (route.quoteExpiresAt !== undefined) {
      const expiresAt = Date.parse(route.quoteExpiresAt);
      if (!Number.isFinite(expiresAt)) {
        reasons.push('malformed_quote_expiry');
      } else if (expiresAt <= Date.now()) {
        reasons.push('stale_quote');
      }
    }

    // Unvalidated fallback routes must not be silently selected.
    if (route.isFallback && !route.fallbackValidated) {
      reasons.push('unvalidated_fallback');
    }

    // Low liquidity check on the route itself.
    if (route.availableLiquidity !== undefined) {
      if (!this.isNonNegativeAmount(route.availableLiquidity)) {
        reasons.push('malformed_liquidity');
      } else if (this.compareAmounts(route.availableLiquidity, route.amount) < 0) {
        reasons.push('insufficient_liquidity');
      }
    }

    // Registry validation for endpoints.
    let normalizedFromToken = route.fromToken;
    let normalizedToToken = route.toToken;
    if (this.registry) {
      if (!this.registry.isChainSupported(route.fromChain)) {
        reasons.push(`unsupported_from_chain:${route.fromChain}`);
      }
      if (!this.registry.isChainSupported(route.toChain)) {
        reasons.push(`unsupported_to_chain:${route.toChain}`);
      }
      const fromAsset = this.registry.getAsset(route.fromChain, route.fromToken);
      if (!fromAsset) {
        reasons.push(`unsupported_from_asset:${route.fromChain}:${route.fromToken}`);
      } else {
        normalizedFromToken = this.registry.normalizeToken(route.fromChain, route.fromToken) ?? fromAsset.symbol;
      }
      const toAsset = this.registry.getAsset(route.toChain, route.toToken);
      if (!toAsset) {
        reasons.push(`unsupported_to_asset:${route.toChain}:${route.toToken}`);
      } else {
        normalizedToToken = this.registry.normalizeToken(route.toChain, route.toToken) ?? toAsset.symbol;
      }
    }

    // Validate every hop when present.
    const normalizedHops: BridgeRouteHop[] = [];
    if (route.hops !== undefined && !Array.isArray(route.hops)) {
      reasons.push("malformed_hops");
    }
    if (Array.isArray(route.hops) && route.hops.length > 0) {
      route.hops.forEach((hop, idx) => {
        if (!hop || typeof hop !== 'object') {
          reasons.push(`malformed_hop:${idx}`);
          return;
        }
        if (this.registry) {
          if (!this.registry.isChainSupported(hop.fromChain)) {
            reasons.push(`unsupported_hop_from_chain:${idx}:${hop.fromChain}`);
          }
          if (!this.registry.isChainSupported(hop.toChain)) {
            reasons.push(`unsupported_hop_to_chain:${idx}:${hop.toChain}`);
          }
          const hopFrom = this.registry.getAsset(hop.fromChain, hop.fromToken);
          if (!hopFrom) {
            reasons.push(`unsupported_hop_from_asset:${idx}:${hop.fromChain}:${hop.fromToken}`);
          }
          const hopTo = this.registry.getAsset(hop.toChain, hop.toToken);
          if (!hopTo) {
            reasons.push(`unsupported_hop_to_asset:${idx}:${hop.toChain}:${hop.toToken}`);
          }
        }
        if (hop.availableLiquidity !== undefined) {
          if (!this.isNonNegativeAmount(hop.availableLiquidity)) {
            reasons.push(`malformed_hop_liquidity:${idx}`);
          } else if (this.compareAmounts(hop.availableLiquidity, route.amount) < 0) {
            reasons.push(`insufficient_hop_liquidity:${idx}`);
          }
        }
        normalizedHops.push({
          ...hop,
          fromToken: this.registry?.normalizeToken(hop.fromChain, hop.fromToken) ?? hop.fromToken,
          toToken: this.registry?.normalizeToken(hop.toChain, hop.toToken) ?? hop.toToken,
        });
      });
    }

    return {
      valid: reasons.length === 0,
      reasons,
      normalizedFromToken,
      normalizedToToken,
      normalizedHops: normalizedHops.length > 0 ? normalizedHops : undefined,
    };
  }

  private isPositiveAmount(value: unknown): boolean {
    if (typeof value !== 'string' || value.trim() === '') return false;
    const num = Number(value);
    return Number.isFinite(num) && num > 0;
  }

  private isNonNegativeAmount(value: unknown): boolean {
    if (typeof value !== 'string' || value.trim() === '') return false;
    const num = Number(value);
    return Number.isFinite(num) && num >= 0;
  }

  private compareAmounts(a: string, b: string): number {
    const numA = Number(a);
    const numB = Number(b);
    if (!Number.isFinite(numA) || !Number.isFinite(numB)) return -1;
    if (numA === numB) return 0;
    return numA > numB ? 1 : -1;
  }



  static getInstance(): RouteRanker {
    if (!RouteRanker.instance) {
      RouteRanker.instance = new RouteRanker();
    }
    return RouteRanker.instance;
  }

  /**
   * Register or update provider circuit-breaker health (including recovery-probe status).
   */
  setProviderHealth(provider: string, health: ProviderHealth): void {
    this.providerHealth.set(provider, { ...health });
  }

  /**
   * Get the current circuit-breaker health for a provider, if known.
   */
  getProviderHealth(provider: string): ProviderHealth | undefined {
    const health = this.providerHealth.get(provider);
    return health ? { ...health } : undefined;
  }

  /**
   * Clear provider health state (useful for tests and resets).
   */
  clearProviderHealth(): void {
    this.providerHealth.clear();
  }

  /**
   * Register a telemetry sink for sanitized route-decision events.
   */
  setTelemetrySink(sink?: RouteTelemetrySink): void {
    this.telemetrySink = sink;
  }

  /**
   * Rank multiple bridge routes based on the given criteria
   */
  rankRoutes(routes: BridgeRoute[], criteria?: Partial<RankingCriteria>): RankedRoute[] {
    const finalCriteria = { ...this.defaultCriteria, ...criteria };
    const now = Date.now();

    // Filter routes based on basic criteria, quote validity and provider health
    const { eligible, exclusions } = this.filterRoutesWithReasons(routes, finalCriteria, now);

    let rankedRoutes: RankedRoute[] = [];

    if (eligible.length > 0) {
      // Calculate scores for each route
      const scoredRoutes = eligible.map(route => ({
        ...route,
        breakdown: this.calculateScoreBreakdown(route, eligible, finalCriteria),
      }));

      // Calculate final scores and sort
      rankedRoutes = scoredRoutes
        .map(route => ({
          ...route,
          score: this.calculateFinalScore(route.breakdown, finalCriteria),
          priceImpactPolicy: this.evaluatePriceImpactPolicy(route, finalCriteria),
        }))
        .sort((a, b) => {
          const scoreDiff = b.score - a.score;
          if (Math.abs(scoreDiff) > Number.EPSILON) return scoreDiff;
          const feeDiff = this.getFeeValue(a) - this.getFeeValue(b);
          if (feeDiff !== 0) return feeDiff;
          const timeDiff = a.estimatedTime - b.estimatedTime;
          if (timeDiff !== 0) return timeDiff;
          if (a.successRate !== b.successRate) return b.successRate - a.successRate;
          if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
          return a.id.localeCompare(b.id);
        })
        .map((route, index) => ({
          ...route,
          rank: index + 1,
          recommendation: this.getRecommendation(route.score, index + 1, scoredRoutes.length),
        }));
    }

    this.recordTelemetry(routes, rankedRoutes, exclusions, finalCriteria);

    return rankedRoutes;
  }

  /**
   * Get the best route for a given set of routes
   */
  getBestRoute(routes: BridgeRoute[], criteria?: Partial<RankingCriteria>): RankedRoute | null {
    const rankedRoutes = this.rankRoutes(routes, criteria);
    return rankedRoutes.length > 0 ? rankedRoutes[0] : null;
  }

  /**
   * Get alternative routes that might be worth considering
   */
  getAlternativeRoutes(
    routes: BridgeRoute[], 
    bestRoute: RankedRoute, 
    criteria?: Partial<RankingCriteria>,
    maxAlternatives: number = 2
  ): RankedRoute[] {
    const rankedRoutes = this.rankRoutes(routes, criteria);
    
    // Filter out the best route and get alternatives
    return rankedRoutes
      .filter(route => route.id !== bestRoute.id)
      .slice(0, maxAlternatives);
  }

  /**
   * Filter routes based on basic criteria
   */
  private filterRoutes(routes: BridgeRoute[], criteria: RankingCriteria): BridgeRoute[] {
    return this.filterRoutesWithReasons(routes, criteria, Date.now()).eligible;
  }

  /**
   * Filter routes and capture the reason each route was excluded.
   */
  private filterRoutesWithReasons(
    routes: BridgeRoute[],
    criteria: RankingCriteria,
    now: number
  ): { eligible: BridgeRoute[]; exclusions: Map<string, string> } {
    const eligible: BridgeRoute[] = [];
    const exclusions = new Map<string, string>();

    for (const route of routes) {
      const reason = this.getExclusionReason(route, criteria, now);
      if (reason) {
        exclusions.set(route.id, reason);
      } else {
        eligible.push(route);
      }
    }

    return { eligible, exclusions };
  }

  /**
   * Determine why a route should be excluded, or null if it is eligible.
   */
  private getExclusionReason(
    route: BridgeRoute,
    criteria: RankingCriteria,
    now: number
  ): string | null {
    const minimumOutput = route.minimumOutputAmount ??
      route.feeBreakdown?.minimumReceived ??
      route.minAmount;
    if (!minimumOutput || minimumOutput.trim() === '') {
      return 'minimum_output_not_enforceable';
    }
    const minimumValue = Number(minimumOutput);
    if (!Number.isFinite(minimumValue) || minimumValue <= 0) {
      return 'minimum_output_not_enforceable';
    }
    if (route.estimatedOutputAmount !== undefined) {
      const estimatedValue = Number(route.estimatedOutputAmount);
      if (!Number.isFinite(estimatedValue) || estimatedValue <= 0 || minimumValue > estimatedValue) {
        return 'minimum_output_not_enforceable';
      }
    }
    if (route.slippageBps !== undefined &&
        (!Number.isInteger(route.slippageBps) || route.slippageBps < 0 || route.slippageBps > 10000)) {
      return 'minimum_output_not_enforceable';
    }

    // Reject quotes that failed validation against the chain/asset registry.
    if (route.validated === false) {
      return 'unvalidated_quote';
    }

    // Reject expired or stale quotes.
    if (this.isQuoteExpired(route, now)) {
      return 'expired_quote';
    }
    if (route.providerFailed) return 'provider_failed';
    if (route.stale) return 'stale_quote';
    if (this.evaluatePriceImpactPolicy(route, criteria).status === 'rejected') {
      return 'price_impact_exceeded';
    }

    // Check slippage
    if (criteria.maxSlippage && route.slippage && route.slippage > criteria.maxSlippage) {
      return 'slippage_exceeded';
    }

    // Check time
    if (criteria.maxTime && route.estimatedTime > criteria.maxTime) {
      return 'time_exceeded';
    }

    // Check success rate
    if (criteria.minSuccessRate && route.successRate < criteria.minSuccessRate) {
      return 'success_rate_below_minimum';
    }

    // Check excluded providers
    if (criteria.excludeProviders?.includes(route.provider)) {
      return 'provider_excluded';
    }

    // Exclude routes that have been disabled by health monitoring.
    if (stellarRouteHealthMonitor.isRouteDisabled(route.id)) {
      return 'route_disabled';
    }

    // Exclude explicitly unavailable route metrics.
    if (route.networkMetrics?.availability === 0) {
      return 'route_unavailable';
    }

    // Exclude providers whose circuit breaker is open without a successful recovery probe.
    const health = this.providerHealth.get(route.provider);
    if (health && this.isProviderUnhealthy(health)) {
      return 'provider_circuit_open';
    }

    return null;
  }

  /**
   * Check whether a quote is expired or stale.
   */
  private isQuoteExpired(route: BridgeRoute, now: number): boolean {
    if (route.expiresAt === undefined || route.expiresAt === null) {
      return false;
    }
    const expiresAtMs = this.toTimestampMs(route.expiresAt);
    if (expiresAtMs === null) {
      // Malformed expiry is treated as expired to avoid unsafe selection.
      return true;
    }
    return expiresAtMs <= now;
  }

  /**
   * Convert an ISO string or epoch ms value into epoch ms, or null if malformed.
   */
  private toTimestampMs(value: string | number): number | null {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }

  /**
   * Determine whether a provider's circuit breaker should block routing.
   */
  private isProviderUnhealthy(health: ProviderHealth): boolean {
    if (health.healthy === false) {
      return true;
    }
    if (health.state === 'open') {
      return true;
    }
    if (health.state === 'half-open') {
      // Half-open providers are only eligible once a recovery probe has succeeded.
      return health.probeSucceeded !== true;
    }
    return false;
  }

  /**
   * Compute a health multiplier in [0, 1] reflecting circuit-breaker and probe status.
   */
  private getProviderHealthMultiplier(provider: string): number {
    const health = this.providerHealth.get(provider);
    if (!health) {
      return 1;
    }
    if (health.healthy === false || health.state === 'open') {
      return 0;
    }
    if (health.state === 'half-open') {
      return health.probeSucceeded === true ? 0.75 : 0;
    }
    if (health.consecutiveFailures && health.consecutiveFailures > 0) {
      return Math.max(0.5, 1 - health.consecutiveFailures * 0.1);
    }
    return 1;
  }

  /**
   * Evaluate the route-level maximum price impact policy for a route.
   */
  private evaluatePriceImpactPolicy(
    route: BridgeRoute,
    criteria: RankingCriteria
  ): PriceImpactPolicyDecision {
    if (criteria.maxPriceImpact === undefined) {
      return { status: 'accepted', priceImpact: route.priceImpact };
    }

    if (route.priceImpact === undefined) {
      return {
        status: 'flagged',
        reason: 'Price impact unavailable for route',
        maxPriceImpact: criteria.maxPriceImpact,
      };
    }

    if (route.priceImpact > criteria.maxPriceImpact) {
      return {
        status: criteria.flagPriceImpactViolations ? 'flagged' : 'rejected',
        reason: `Price impact ${route.priceImpact}% exceeds maximum ${criteria.maxPriceImpact}%`,
        priceImpact: route.priceImpact,
        maxPriceImpact: criteria.maxPriceImpact,
      };
    }

    return {
      status: 'accepted',
      priceImpact: route.priceImpact,
      maxPriceImpact: criteria.maxPriceImpact,
    };
  }

  /**
   * Calculate individual score components for a route
   */
  private calculateScoreBreakdown(
    route: BridgeRoute, 
    allRoutes: BridgeRoute[], 
    criteria: RankingCriteria
  ) {
    // Fee score (lower is better)
    const feeScores = allRoutes.map(r => this.getFeeValue(r));
    const minFee = Math.min(...feeScores);
    const maxFee = Math.max(...feeScores);
    const feeScore = this.normalizeScore(this.getFeeValue(route), minFee, maxFee, true);

    // Speed score (lower time is better)
    const times = allRoutes.map(r => r.estimatedTime);
    const minTime = Math.min(...times);
    const maxTime = Math.max(...times);
    const speedScore = this.normalizeScore(route.estimatedTime, minTime, maxTime, true);

    // Reliability score (higher success rate is better)
    const successRates = allRoutes.map(r => r.successRate);
    const minSuccess = Math.min(...successRates);
    const maxSuccess = Math.max(...successRates);
    const reliabilityScore = this.normalizeScore(route.successRate, minSuccess, maxSuccess, false);

    // Confidence score (higher confidence is better)
    const confidenceScores = allRoutes.map(r => r.confidence || 0.5);
    const minConfidence = Math.min(...confidenceScores);
    const maxConfidence = Math.max(...confidenceScores);
    const confidenceScore = this.normalizeScore(route.confidence || 0.5, minConfidence, maxConfidence, false);

    // Network score (dynamic Stellar and network conditions)
    const baseNetworkScore = calculateStellarNetworkScore(route, allRoutes);
    const healthMultiplier = this.getProviderHealthMultiplier(route.provider);
    const networkScore = baseNetworkScore * healthMultiplier;

    return {
      feeScore,
      speedScore,
      reliabilityScore,
      confidenceScore,
      networkScore,
    };
  }

  /**
   * Calculate final weighted score
   */
  private calculateFinalScore(
    breakdown: ReturnType<RouteRanker['calculateScoreBreakdown']>,
    criteria: RankingCriteria
  ): number {
    const totalWeight = criteria.feeWeight + criteria.speedWeight +
                     criteria.reliabilityWeight + criteria.confidenceWeight +
                     criteria.networkWeight;
    
    return (
      (breakdown.feeScore * criteria.feeWeight +
       breakdown.speedScore * criteria.speedWeight +
       breakdown.reliabilityScore * criteria.reliabilityWeight +
       breakdown.confidenceScore * criteria.confidenceWeight +
       breakdown.networkScore * criteria.networkWeight) / totalWeight
    );
  }

  /**
   * Normalize a score to 0-1 range
   */
  private normalizeScore(
    value: number, 
    min: number, 
    max: number, 
    lowerIsBetter: boolean
  ): number {
    if (max === min) return 0.5; // All values are the same
    
    const normalized = (value - min) / (max - min);
    return lowerIsBetter ? 1 - normalized : normalized;
  }

  /**
   * Get fee value in USD for comparison
   */
  private getFeeValue(route: BridgeRoute): number {
    // Prefer USD value if available
    if (route.fee.usdValue) {
      return route.fee.usdValue;
    }

    // If no USD value, estimate based on token (this would need price data)
    // For now, return a placeholder
    return parseFloat(route.fee.amount);
  }

  /**
   * Get the total end-to-end fee value in USD for comparison, including gas.
   */
  private getTotalFeeValue(route: BridgeRoute): number {
    const base = this.getFeeValue(route);
    const sourceGas = route.sourceGasEstimate?.usdValue ?? route.gasEstimate?.usdValue ?? 0;
    const destinationGas = route.destinationGasEstimate?.usdValue ?? 0;
    return base + sourceGas + destinationGas;
  }

  /**
   * Get recommendation level based on score and rank
   */
  private getRecommendation(score: number, rank: number, totalRoutes: number): RankedRoute['recommendation'] {
    if (rank === 1 && score > 0.8) return 'best';
    if (score > 0.6 && rank <= Math.ceil(totalRoutes * 0.3)) return 'good';
    if (score > 0.4) return 'acceptable';
    return 'risky';
  }

  /**
   * Get ranking statistics for a set of routes
   */
  getRankingStats(rankedRoutes: RankedRoute[]) {
    if (rankedRoutes.length === 0) {
      return {
        totalRoutes: 0,
        averageScore: 0,
        bestScore: 0,
        scoreRange: { min: 0, max: 0 },
        providerDistribution: {},
      };
    }

    const scores = rankedRoutes.map(r => r.score);
    const providerDistribution = rankedRoutes.reduce((acc, route) => {
      acc[route.provider] = (acc[route.provider] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    return {
      totalRoutes: rankedRoutes.length,
      averageScore: scores.reduce((sum, score) => sum + score, 0) / scores.length,
      bestScore: Math.max(...scores),
      scoreRange: {
        min: Math.min(...scores),
        max: Math.max(...scores),
      },
      providerDistribution,
    };
  }

  /**
   * Update default ranking criteria
   */
  updateDefaultCriteria(criteria: Partial<RankingCriteria>) {
    this.defaultCriteria = { ...this.defaultCriteria, ...criteria };
  }

  /**
   * Get current default criteria
   */
  getDefaultCriteria(): RankingCriteria {
    return { ...this.defaultCriteria };
  }

  /**
   * Emit sanitized route-decision telemetry (inputs and outcomes) without secrets.
   */
  private recordTelemetry(
    routes: BridgeRoute[],
    rankedRoutes: RankedRoute[],
    exclusions: Map<string, string>,
    criteria: RankingCriteria
  ): void {
    if (!this.telemetrySink) {
      return;
    }

    const rankById = new Map(rankedRoutes.map(r => [r.id, r]));

    const event: RouteDecisionTelemetry = {
      timestamp: new Date().toISOString(),
      criteria: {
        feeWeight: criteria.feeWeight,
        speedWeight: criteria.speedWeight,
        reliabilityWeight: criteria.reliabilityWeight,
        confidenceWeight: criteria.confidenceWeight,
        networkWeight: criteria.networkWeight,
        maxSlippage: criteria.maxSlippage,
        maxTime: criteria.maxTime,
        minSuccessRate: criteria.minSuccessRate,
        excludedProviderCount: criteria.excludeProviders?.length ?? 0,
      },
      inputs: routes.map(route => {
        const health = this.providerHealth.get(route.provider);
        return {
          routeId: route.id,
          provider: route.provider,
          fromChain: route.fromChain,
          toChain: route.toChain,
          fromToken: route.fromToken,
          toToken: route.toToken,
          amount: route.amount,
          feeAmount: route.fee.amount,
          feeToken: route.fee.token,
          feeUsdValue: route.fee.usdValue,
          gasAmount: route.gasEstimate?.amount,
          gasToken: route.gasEstimate?.token,
          gasUsdValue: route.gasEstimate?.usdValue,
          estimatedTime: route.estimatedTime,
          successRate: route.successRate,
          slippage: route.slippage,
          minAmount: route.minAmount,
          confidence: route.confidence,
          expiresAt: route.expiresAt !== undefined ? String(route.expiresAt) : undefined,
          validated: route.validated,
          providerHealth: health
            ? {
                state: health.state,
                probeSucceeded: health.probeSucceeded,
                lastProbeAt:
                  health.lastProbeAt !== undefined ? String(health.lastProbeAt) : undefined,
                consecutiveFailures: health.consecutiveFailures,
                healthy: health.healthy,
              }
            : undefined,
        };
      }),
      outcomes: routes.map(route => {
        const ranked = rankById.get(route.id);
        const exclusionReason = exclusions.get(route.id);
        return {
          routeId: route.id,
          provider: route.provider,
          rank: ranked?.rank ?? 0,
          score: ranked?.score ?? 0,
          recommendation: ranked?.recommendation ?? 'risky',
          excluded: exclusionReason !== undefined,
          exclusionReason,
        };
      }),
    };

    try {
      this.telemetrySink(event);
    } catch {
      // Telemetry must never break route selection.
    }
  }
}

// Export singleton instance
export const routeRanker = RouteRanker.getInstance();
