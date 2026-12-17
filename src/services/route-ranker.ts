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
  slippage?: number; // percentage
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

export interface RouteDecisionTelemetry {
  routeId: string;
  provider: string;
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  amount: string;
  valid: boolean;
  reasons: string[];
  score?: number;
  rank?: number;
  recommendation?: RankedRoute['recommendation'];
  timestamp: string;
}

export interface RouteTelemetrySink {
  record(event: RouteDecisionTelemetry): void;
}

export interface RouteRankerOptions {
  registry?: SupportedAssetRegistry;
  telemetry?: RouteTelemetrySink;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

export interface RankingCriteria {
  feeWeight: number; // 0-1, importance of low fees
  speedWeight: number; // 0-1, importance of fast execution
  reliabilityWeight: number; // 0-1, importance of high success rate
  confidenceWeight: number; // 0-1, importance of confident estimates
  networkWeight: number; // 0-1, importance of real-time network conditions
  maxSlippage?: number; // maximum acceptable slippage percentage
  maxTime?: number; // maximum acceptable time in minutes
  minSuccessRate?: number; // minimum acceptable success rate
  excludeProviders?: string[]; // providers to exclude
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
  /** Canonicalized asset identifiers after registry normalization. */
  normalizedFromToken: string;
  normalizedToToken: string;
  /** Separated estimate components for display. */
  estimates: {
    principal: { amount: string; token: string };
    fees: { amount: string; token: string; usdValue?: number };
    gas?: { amount: string; token: string; usdValue?: number };
    minimumReceived: { amount: string; token: string };
  };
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
    maxTime: 60, // 1 hour
    minSuccessRate: 0.8, // 80%
  };

  private registry?: SupportedAssetRegistry;
  private telemetry?: RouteTelemetrySink;
  private now: () => number;

  private constructor(options: RouteRankerOptions = {}) {
    this.registry = options.registry;
    this.telemetry = options.telemetry;
    this.now = options.now ?? (() => Date.now());
  }

  static getInstance(): RouteRanker {
    if (!RouteRanker.instance) {
      RouteRanker.instance = new RouteRanker();
    }
    return RouteRanker.instance;
  }

  /**
   * Configure the supported asset registry and telemetry sink used for validation.
   */
  configure(options: RouteRankerOptions): void {
    if (options.registry !== undefined) {
      this.registry = options.registry;
    }
    if (options.telemetry !== undefined) {
      this.telemetry = options.telemetry;
    }
    if (options.now !== undefined) {
      this.now = options.now;
    }
  }

  /**
   * Rank multiple bridge routes based on the given criteria
   */
  rankRoutes(routes: BridgeRoute[], criteria?: Partial<RankingCriteria>): RankedRoute[] {
    const finalCriteria = { ...this.defaultCriteria, ...criteria };

    // Validate every route and hop against the supported asset registry before ranking.
    const validatedRoutes: Array<{ route: BridgeRoute; validation: RouteValidationResult }> = [];
    for (const route of routes) {
      const validation = this.validateRoute(route);
      this.emitTelemetry(route, validation);
      if (validation.valid) {
        validatedRoutes.push({ route, validation });
      }
    }

    // Filter routes based on basic criteria
    const filteredRoutes = this.filterRoutes(
      validatedRoutes.map(v => v.route),
      finalCriteria
    );

    if (filteredRoutes.length === 0) {
      return [];
    }

    const validationById = new Map(
      validatedRoutes.map(v => [v.route.id, v.validation])
    );

    // Calculate scores for each route
    const scoredRoutes = filteredRoutes.map(route => ({
      ...route,
      breakdown: this.calculateScoreBreakdown(route, filteredRoutes, finalCriteria),
    }));

    // Calculate final scores and sort
    const rankedRoutes = scoredRoutes
      .map(route => ({
        ...route,
        score: this.calculateFinalScore(route.breakdown, finalCriteria),
      }))
      .sort((a, b) => b.score - a.score)
      .map((route, index) => {
        const validation = validationById.get(route.id);
        const normalizedFromToken = validation?.normalizedFromToken ?? route.fromToken;
        const normalizedToToken = validation?.normalizedToToken ?? route.toToken;
        const ranked: RankedRoute = {
          ...route,
          rank: index + 1,
          recommendation: this.getRecommendation(route.score, index + 1, scoredRoutes.length),
          normalizedFromToken,
          normalizedToToken,
          estimates: this.buildEstimates(route, normalizedFromToken, normalizedToToken),
        };
        this.emitOutcomeTelemetry(ranked);
        return ranked;
      });

    return rankedRoutes;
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
      } else if (expiresAt <= this.now()) {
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
    if (route.hops && route.hops.length > 0) {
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

  private buildEstimates(
    route: BridgeRoute,
    normalizedFromToken: string,
    normalizedToToken: string
  ): RankedRoute['estimates'] {
    const principal = { amount: route.amount, token: normalizedFromToken };
    const fees = {
      amount: route.fee.amount,
      token: this.registry?.normalizeToken(route.toChain, route.fee.token) ?? route.fee.token,
      usdValue: route.fee.usdValue,
    };
    const gas = route.gasEstimate
      ? {
          amount: route.gasEstimate.amount,
          token: this.registry?.normalizeToken(route.fromChain, route.gasEstimate.token) ?? route.gasEstimate.token,
          usdValue: route.gasEstimate.usdValue,
        }
      : undefined;

    let minimumReceived = route.minAmount;
    if (!minimumReceived) {
      // Derive minimum received from slippage when not explicitly provided.
      const slippage = route.slippage ?? 0;
      const principalNum = Number(route.amount);
      if (Number.isFinite(principalNum)) {
        const min = principalNum * (1 - slippage / 100);
        minimumReceived = min > 0 ? min.toString() : '0';
      } else {
        minimumReceived = '0';
      }
    }

    return {
      principal,
      fees,
      gas,
      minimumReceived: { amount: minimumReceived, token: normalizedToToken },
    };
  }

  private emitTelemetry(route: BridgeRoute, validation: RouteValidationResult): void {
    if (!this.telemetry) return;
    this.telemetry.record({
      routeId: route?.id ?? 'unknown',
      provider: route?.provider ?? 'unknown',
      fromChain: route?.fromChain ?? 'unknown',
      toChain: route?.toChain ?? 'unknown',
      fromToken: validation.normalizedFromToken ?? route?.fromToken ?? 'unknown',
      toToken: validation.normalizedToToken ?? route?.toToken ?? 'unknown',
      amount: route?.amount ?? '0',
      valid: validation.valid,
      reasons: validation.reasons,
      timestamp: new Date(this.now()).toISOString(),
    });
  }

  private emitOutcomeTelemetry(ranked: RankedRoute): void {
    if (!this.telemetry) return;
    this.telemetry.record({
      routeId: ranked.id,
      provider: ranked.provider,
      fromChain: ranked.fromChain,
      toChain: ranked.toChain,
      fromToken: ranked.normalizedFromToken,
      toToken: ranked.normalizedToToken,
      amount: ranked.amount,
      valid: true,
      reasons: [],
      score: ranked.score,
      rank: ranked.rank,
      recommendation: ranked.recommendation,
      timestamp: new Date(this.now()).toISOString(),
    });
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
    return routes.filter(route => {
      // Check slippage
      if (criteria.maxSlippage && route.slippage && route.slippage > criteria.maxSlippage) {
        return false;
      }

      // Check time
      if (criteria.maxTime && route.estimatedTime > criteria.maxTime) {
        return false;
      }

      // Check success rate
      if (criteria.minSuccessRate && route.successRate < criteria.minSuccessRate) {
        return false;
      }

      // Check excluded providers
      if (criteria.excludeProviders?.includes(route.provider)) {
        return false;
      }

      // Exclude routes that have been disabled by health monitoring.
      if (stellarRouteHealthMonitor.isRouteDisabled(route.id)) {
        return false;
      }

      // Exclude explicitly unavailable route metrics.
      if (route.networkMetrics?.availability === 0) {
        return false;
      }

      // Exclude unvalidated fallback routes.
      if (route.isFallback && !route.fallbackValidated) {
        return false;
      }

      return true;
    });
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
    const networkScore = calculateStellarNetworkScore(route, allRoutes);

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
}

// Export singleton instance
export const routeRanker = RouteRanker.getInstance();
