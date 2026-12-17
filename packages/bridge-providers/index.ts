import { BridgeRoute, RankedRoute, routeRanker } from '../../src/services/route-ranker';

export interface BridgeProvider {
  name: string;
  getRoutes(params: BridgeParams): Promise<BridgeRoute[]>;
  isAvailable(): boolean;
  getSupportedChains(): string[];
  getSupportedTokens(): string[];
}

export interface ProviderMetrics {
  reliability?: number; // 0-1
  availability?: number; // 0-1
  latencyMs?: number;
  failureRate?: number; // 0-1
}

export interface ProviderPriorityConfig {
  reliabilityWeight?: number;
  availabilityWeight?: number;
  latencyWeight?: number;
  failureWeight?: number;
}

export interface BridgeParams {
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  amount: string;
  userAddress?: string;
  slippage?: number;
}

export interface SupportedAsset {
  chain: string;
  symbol: string;
  address?: string;
  decimals: number;
  wrappedNative?: boolean;
  native?: boolean;
}

export interface SupportedAssetRegistry {
  isChainSupported(chain: string): boolean;
  getAsset(chain: string, token: string): SupportedAsset | undefined;
  normalizeToken(chain: string, token: string): string | undefined;
}

export interface ProviderQuoteResult {
  provider: string;
  status: 'ok' | 'timeout' | 'error';
  routes: BridgeRoute[];
  error?: string;
  durationMs: number;
}

export interface QuoteValidationContext {
  registry: SupportedAssetRegistry;
  now?: number;
  maxQuoteAgeMs?: number;
  minLiquidityUsd?: number;
  preflight?: (route: BridgeRoute, params: BridgeParams) => boolean | Promise<boolean>;
}

export interface QuoteTelemetryEvent {
  type: 'provider_timeout' | 'provider_error' | 'route_rejected' | 'fallback_selected' | 'no_qualified_route';
  provider?: string;
  routeId?: string;
  reason?: string;
  durationMs?: number;
  timestamp: number;
}

export type QuoteTelemetrySink = (event: QuoteTelemetryEvent) => void;

const DEFAULT_QUOTE_TIMEOUT_MS = 5000;
const DEFAULT_MAX_QUOTE_AGE_MS = 60_000;
const DEFAULT_MIN_LIQUIDITY_USD = 0;

const NATIVE_ALIASES = new Set(['native', 'eth', 'ether', 'matic', 'pol', 'bnb', 'avax', 'native-token']);
const WRAPPED_NATIVE_ALIASES: Record<string, string> = {
  weth: 'WETH',
  wmatic: 'WMATIC',
  wpol: 'WPOL',
  wbnb: 'WBNB',
  wavax: 'WAVAX',
};

/**
 * Normalize native-token and wrapped-native asset identifiers to a canonical symbol.
 */
export function normalizeAssetIdentifier(token: string): string {
  const trimmed = (token ?? '').trim();
  if (!trimmed) {
    return '';
  }
  const lower = trimmed.toLowerCase();
  if (NATIVE_ALIASES.has(lower)) {
    return 'NATIVE';
  }
  if (WRAPPED_NATIVE_ALIASES[lower]) {
    return WRAPPED_NATIVE_ALIASES[lower];
  }
  return trimmed.toUpperCase();
}

/**
 * Default registry backed by provider-declared chains/tokens. Treats provider data as untrusted
 * and only accepts canonical, registered assets.
 */
export class DefaultSupportedAssetRegistry implements SupportedAssetRegistry {
  private chains = new Set<string>();
  private assets = new Map<string, SupportedAsset>();

  constructor(entries: SupportedAsset[] = []) {
    for (const entry of entries) {
      this.register(entry);
    }
  }

  register(entry: SupportedAsset): void {
    const chain = entry.chain.toLowerCase();
    this.chains.add(chain);
    const canonical = normalizeAssetIdentifier(entry.symbol);
    this.assets.set(`${chain}:${canonical}`, { ...entry, chain, symbol: canonical });
  }

  isChainSupported(chain: string): boolean {
    return this.chains.has((chain ?? '').toLowerCase());
  }

  getAsset(chain: string, token: string): SupportedAsset | undefined {
    const canonical = normalizeAssetIdentifier(token);
    return this.assets.get(`${(chain ?? '').toLowerCase()}:${canonical}`);
  }

  normalizeToken(chain: string, token: string): string | undefined {
    const asset = this.getAsset(chain, token);
    return asset?.symbol;
  }
}

export class BridgeProviderManager {
  private static instance: BridgeProviderManager;
  private providers: Map<string, BridgeProvider> = new Map();
  private providerMetrics: Map<string, ProviderMetrics> = new Map();
  private providerPriorityConfig: Required<ProviderPriorityConfig> = {
    reliabilityWeight: 0.4,
    availabilityWeight: 0.3,
    latencyWeight: 0.2,
    failureWeight: 0.1,
  };
  private quoteTimeoutMs: number = DEFAULT_QUOTE_TIMEOUT_MS;
  private telemetrySink: QuoteTelemetrySink | null = null;
  private registry: SupportedAssetRegistry | null = null;

  private constructor() {}

  /**
   * Configure bounded quote timeout (ms).
   */
  setQuoteTimeoutMs(timeoutMs: number): void {
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      this.quoteTimeoutMs = timeoutMs;
    }
  }

  /**
   * Register a telemetry sink for sanitized route decision events.
   */
  setTelemetrySink(sink: QuoteTelemetrySink | null): void {
    this.telemetrySink = sink;
  }

  /**
   * Register the supported asset registry used to validate provider responses.
   */
  setSupportedAssetRegistry(registry: SupportedAssetRegistry | null): void {
    this.registry = registry;
  }

  private emitTelemetry(event: Omit<QuoteTelemetryEvent, 'timestamp'>): void {
    if (!this.telemetrySink) {
      return;
    }
    try {
      this.telemetrySink({ ...event, timestamp: Date.now() });
    } catch {
      // Telemetry must never break routing.
    }
  }

  private buildRegistry(): SupportedAssetRegistry {
    if (this.registry) {
      return this.registry;
    }
    const entries: SupportedAsset[] = [];
    for (const provider of this.providers.values()) {
      for (const chain of provider.getSupportedChains()) {
        for (const token of provider.getSupportedTokens()) {
          entries.push({ chain, symbol: token, decimals: 18 });
        }
      }
    }
    return new DefaultSupportedAssetRegistry(entries);
  }

  /**
   * Call a provider with a bounded timeout and AbortSignal.
   */
  private async callProviderWithTimeout(
    provider: BridgeProvider,
    params: BridgeParams,
  ): Promise<ProviderQuoteResult> {
    const startedAt = Date.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<ProviderQuoteResult>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve({
          provider: provider.name,
          status: 'timeout',
          routes: [],
          error: `Provider ${provider.name} timed out after ${this.quoteTimeoutMs}ms`,
          durationMs: Date.now() - startedAt,
        });
      }, this.quoteTimeoutMs);
    });

    const callPromise = (async (): Promise<ProviderQuoteResult> => {
      try {
        const routes = await provider.getRoutes(params);
        return {
          provider: provider.name,
          status: 'ok',
          routes: Array.isArray(routes) ? routes : [],
          durationMs: Date.now() - startedAt,
        };
      } catch (error) {
        return {
          provider: provider.name,
          status: 'error',
          routes: [],
          error: error instanceof Error ? error.message : 'Unknown provider error',
          durationMs: Date.now() - startedAt,
        };
      }
    })();

    try {
      return await Promise.race([callPromise, timeoutPromise]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * Validate a single route against the registry, canonical asset normalization,
   * quote validity window, liquidity and optional preflight.
   */
  private async validateRoute(
    route: BridgeRoute,
    params: BridgeParams,
    context: QuoteValidationContext,
  ): Promise<{ valid: boolean; reason?: string; normalized?: BridgeRoute }> {
    if (!route || typeof route !== 'object') {
      return { valid: false, reason: 'malformed_route' };
    }
    if (!route.id || !route.fromChain || !route.toChain || !route.fromToken || !route.toToken) {
      return { valid: false, reason: 'missing_route_fields' };
    }
    if (route.fromChain.toLowerCase() !== params.fromChain.toLowerCase() ||
        route.toChain.toLowerCase() !== params.toChain.toLowerCase()) {
      return { valid: false, reason: 'chain_mismatch' };
    }

    const registry = context.registry;
    if (!registry.isChainSupported(route.fromChain) || !registry.isChainSupported(route.toChain)) {
      return { valid: false, reason: 'unsupported_chain' };
    }

    const fromAsset = registry.getAsset(route.fromChain, route.fromToken);
    const toAsset = registry.getAsset(route.toChain, route.toToken);
    if (!fromAsset || !toAsset) {
      return { valid: false, reason: 'unsupported_asset' };
    }

    const normalizedFrom = registry.normalizeToken(route.fromChain, route.fromToken);
    const normalizedTo = registry.normalizeToken(route.toChain, route.toToken);
    if (!normalizedFrom || !normalizedTo) {
      return { valid: false, reason: 'asset_normalization_failed' };
    }

    // Validity window check
    const now = context.now ?? Date.now();
    const maxAge = context.maxQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS;
    const quoteTimestamp = (route as unknown as { timestamp?: number; validUntil?: number });
    if (typeof quoteTimestamp.validUntil === 'number' && quoteTimestamp.validUntil < now) {
      return { valid: false, reason: 'stale_quote' };
    }
    if (typeof quoteTimestamp.timestamp === 'number' && now - quoteTimestamp.timestamp > maxAge) {
      return { valid: false, reason: 'stale_quote' };
    }

    // Liquidity check
    const minLiquidity = context.minLiquidityUsd ?? DEFAULT_MIN_LIQUIDITY_USD;
    const liquidity = (route as unknown as { liquidityUsd?: number }).liquidityUsd;
    if (typeof liquidity === 'number' && liquidity < minLiquidity) {
      return { valid: false, reason: 'low_liquidity' };
    }

    // Preflight check
    if (context.preflight) {
      try {
        const ok = await context.preflight(route, params);
        if (!ok) {
          return { valid: false, reason: 'preflight_failed' };
        }
      } catch {
        return { valid: false, reason: 'preflight_error' };
      }
    }

    return {
      valid: true,
      normalized: {
        ...route,
        fromToken: normalizedFrom,
        toToken: normalizedTo,
      },
    };
  }

  static getInstance(): BridgeProviderManager {
    if (!BridgeProviderManager.instance) {
      BridgeProviderManager.instance = new BridgeProviderManager();
    }
    return BridgeProviderManager.instance;
  }

  /**
   * Register a bridge provider
   */
  registerProvider(provider: BridgeProvider) {
    this.providers.set(provider.name, provider);
  }

  /**
   * Update priority metrics for a provider
   */
  updateProviderMetrics(providerName: string, metrics: ProviderMetrics) {
    if (!this.providers.has(providerName)) {
      throw new Error(`Provider ${providerName} not found`);
    }

    this.providerMetrics.set(providerName, {
      ...this.providerMetrics.get(providerName),
      ...metrics,
    });
  }

  /**
   * Get the current computed priority for a provider
   */
  getProviderPriority(providerName: string): number {
    const metrics = this.providerMetrics.get(providerName);
    if (!metrics) {
      return 0.5;
    }

    const reliabilityScore = this.toScore(metrics.reliability, false);
    const availabilityScore = this.toScore(metrics.availability, false);
    const latencyScore = this.toScore(metrics.latencyMs, true);
    const failureScore = this.toScore(metrics.failureRate, true);

    const totalWeight =
      this.providerPriorityConfig.reliabilityWeight +
      this.providerPriorityConfig.availabilityWeight +
      this.providerPriorityConfig.latencyWeight +
      this.providerPriorityConfig.failureWeight;

    return (
      reliabilityScore * this.providerPriorityConfig.reliabilityWeight +
      availabilityScore * this.providerPriorityConfig.availabilityWeight +
      latencyScore * this.providerPriorityConfig.latencyWeight +
      failureScore * this.providerPriorityConfig.failureWeight
    ) / totalWeight;
  }

  /**
   * Get a list of providers ordered by their current priority.
   */
  getProvidersByPriority() {
    return Array.from(this.providers.values())
      .map((provider) => ({
        provider,
        priority: this.getProviderPriority(provider.name),
      }))
      .sort((left, right) => right.priority - left.priority);
  }

  /**
   * Normalize a single priority metric to a 0-1 score.
   */
  private toScore(value: number | undefined, lowerIsBetter: boolean): number {
    if (typeof value !== 'number' || Number.isNaN(value) || !Number.isFinite(value)) {
      return 0.5;
    }

    const normalizedValue = lowerIsBetter
      ? value <= 1
        ? Math.min(1, Math.max(0, value))
        : Math.min(1, Math.max(0, value / 1000))
      : Math.min(1, Math.max(0, value));

    if (!lowerIsBetter) {
      return normalizedValue;
    }

    return 1 - normalizedValue;
  }

  /**
   * Unregister a bridge provider
   */
  unregisterProvider(name: string) {
    this.providers.delete(name);
    this.providerMetrics.delete(name);
  }

  /**
   * Get all available routes from all providers with bounded timeouts and validation.
   */
  async getAllRoutes(
    params: BridgeParams,
    validationContext?: Partial<QuoteValidationContext>,
  ): Promise<BridgeRoute[]> {
    const availableProviders = this.getProvidersByPriority()
      .map((entry) => entry.provider)
      .filter((provider) => provider.isAvailable());

    const context: QuoteValidationContext = {
      registry: validationContext?.registry ?? this.buildRegistry(),
      now: validationContext?.now,
      maxQuoteAgeMs: validationContext?.maxQuoteAgeMs,
      minLiquidityUsd: validationContext?.minLiquidityUsd,
      preflight: validationContext?.preflight,
    };

    const results = await Promise.all(
      availableProviders.map((provider) => this.callProviderWithTimeout(provider, params)),
    );

    const qualifiedRoutes: BridgeRoute[] = [];
    let fallbackUsed = false;

    for (const result of results) {
      if (result.status === 'timeout') {
        this.emitTelemetry({
          type: 'provider_timeout',
          provider: result.provider,
          reason: result.error,
          durationMs: result.durationMs,
        });
        continue;
      }
      if (result.status === 'error') {
        this.emitTelemetry({
          type: 'provider_error',
          provider: result.provider,
          reason: result.error,
          durationMs: result.durationMs,
        });
        continue;
      }

      for (const route of result.routes) {
        const validation = await this.validateRoute(route, params, context);
        if (!validation.valid || !validation.normalized) {
          this.emitTelemetry({
            type: 'route_rejected',
            provider: result.provider,
            routeId: route?.id,
            reason: validation.reason,
          });
          continue;
        }
        qualifiedRoutes.push(validation.normalized);
      }
    }

    if (qualifiedRoutes.length === 0) {
      this.emitTelemetry({
        type: 'no_qualified_route',
        reason: 'no_provider_returned_valid_route',
      });
      throw new Error('No qualified bridge route available: all providers failed validation or timed out');
    }

    if (fallbackUsed) {
      this.emitTelemetry({ type: 'fallback_selected' });
    }

    return qualifiedRoutes;
  }

  /**
   * Get ranked routes from all providers
   */
  async getRankedRoutes(
    params: BridgeParams, 
    criteria?: import('../../src/services/route-ranker').RankingCriteria,
    validationContext?: Partial<QuoteValidationContext>,
  ): Promise<RankedRoute[]> {
    const allRoutes = await this.getAllRoutes(params, validationContext);
    const rankedRoutes = routeRanker.rankRoutes(allRoutes, criteria);

    return rankedRoutes.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }

      return this.getProviderPriority(b.provider) - this.getProviderPriority(a.provider);
    });
  }

  /**
   * Get best route from all providers
   */
  async getBestRoute(
    params: BridgeParams,
    criteria?: import('../../src/services/route-ranker').RankingCriteria,
    validationContext?: Partial<QuoteValidationContext>,
  ): Promise<RankedRoute | null> {
    const rankedRoutes = await this.getRankedRoutes(params, criteria, validationContext);
    return rankedRoutes.length > 0 ? rankedRoutes[0] : null;
  }

  /**
   * Get routes from specific provider
   */
  async getProviderRoutes(
    providerName: string,
    params: BridgeParams,
    validationContext?: Partial<QuoteValidationContext>,
  ): Promise<BridgeRoute[]> {
    const provider = this.providers.get(providerName);
    if (!provider) {
      throw new Error(`Provider ${providerName} not found`);
    }
    if (!provider.isAvailable()) {
      throw new Error(`Provider ${providerName} is not available`);
    }

    const context: QuoteValidationContext = {
      registry: validationContext?.registry ?? this.buildRegistry(),
      now: validationContext?.now,
      maxQuoteAgeMs: validationContext?.maxQuoteAgeMs,
      minLiquidityUsd: validationContext?.minLiquidityUsd,
      preflight: validationContext?.preflight,
    };

    const result = await this.callProviderWithTimeout(provider, params);
    if (result.status === 'timeout') {
      this.emitTelemetry({
        type: 'provider_timeout',
        provider: result.provider,
        reason: result.error,
        durationMs: result.durationMs,
      });
      throw new Error(result.error ?? `Provider ${providerName} timed out`);
    }
    if (result.status === 'error') {
      this.emitTelemetry({
        type: 'provider_error',
        provider: result.provider,
        reason: result.error,
        durationMs: result.durationMs,
      });
      throw new Error(result.error ?? `Provider ${providerName} failed`);
    }

    const qualified: BridgeRoute[] = [];
    for (const route of result.routes) {
      const validation = await this.validateRoute(route, params, context);
      if (!validation.valid || !validation.normalized) {
        this.emitTelemetry({
          type: 'route_rejected',
          provider: result.provider,
          routeId: route?.id,
          reason: validation.reason,
        });
        continue;
      }
      qualified.push(validation.normalized);
    }

    if (qualified.length === 0) {
      this.emitTelemetry({
        type: 'no_qualified_route',
        provider: providerName,
        reason: 'no_valid_route_from_provider',
      });
      throw new Error(`Provider ${providerName} returned no valid routes`);
    }

    return qualified;
  }

  /**
   * Get all supported chains across providers
   */
  getSupportedChains(): string[] {
    const chains = new Set<string>();
    for (const provider of this.providers.values()) {
      provider.getSupportedChains().forEach(chain => chains.add(chain));
    }
    return Array.from(chains);
  }

  /**
   * Get all supported tokens across providers
   */
  getSupportedTokens(): string[] {
    const tokens = new Set<string>();
    for (const provider of this.providers.values()) {
      provider.getSupportedTokens().forEach(token => tokens.add(token));
    }
    return Array.from(tokens);
  }

  /**
   * Get provider statistics
   */
  getProviderStats(): {
    totalProviders: number;
    availableProviders: number;
    providers: Array<{
      name: string;
      available: boolean;
      supportedChains: number;
      supportedTokens: number;
      priority: number;
    }>;
  } {
    const providers = Array.from(this.providers.values()).map((provider) => ({
      name: provider.name,
      available: provider.isAvailable(),
      supportedChains: provider.getSupportedChains().length,
      supportedTokens: provider.getSupportedTokens().length,
      priority: this.getProviderPriority(provider.name),
    }));

    return {
      totalProviders: providers.length,
      availableProviders: providers.filter((p) => p.available).length,
      providers,
    };
  }
}

// Example provider implementation
export class ExampleBridgeProvider implements BridgeProvider {
  name = 'ExampleBridge';
  
  async getRoutes(params: BridgeParams): Promise<BridgeRoute[]> {
    // This would make actual API calls to the bridge provider
    // For now, return mock data
    return [
      {
        id: `${this.name}-1`,
        fromChain: params.fromChain,
        toChain: params.toChain,
        fromToken: params.fromToken,
        toToken: params.toToken,
        amount: params.amount,
        fee: {
          amount: '0.001',
          token: 'ETH',
          usdValue: 2.5,
        },
        estimatedTime: 15,
        successRate: 0.95,
        provider: this.name,
        gasEstimate: {
          amount: '0.005',
          token: 'ETH',
          usdValue: 12.5,
        },
        slippage: 0.5,
        confidence: 0.9,
      },
      {
        id: `${this.name}-2`,
        fromChain: params.fromChain,
        toChain: params.toChain,
        fromToken: params.fromToken,
        toToken: params.toToken,
        amount: params.amount,
        fee: {
          amount: '0.002',
          token: 'ETH',
          usdValue: 5.0,
        },
        estimatedTime: 8,
        successRate: 0.92,
        provider: this.name,
        gasEstimate: {
          amount: '0.008',
          token: 'ETH',
          usdValue: 20.0,
        },
        slippage: 0.3,
        confidence: 0.85,
      },
    ];
  }

  isAvailable(): boolean {
    return true; // Check if provider is online/maintained
  }

  getSupportedChains(): string[] {
    return ['ethereum', 'polygon', 'arbitrum', 'optimism', 'base'];
  }

  getSupportedTokens(): string[] {
    return ['ETH', 'USDC', 'USDT', 'DAI'];
  }
}

// Export singleton instance
export const bridgeProviderManager = BridgeProviderManager.getInstance();
