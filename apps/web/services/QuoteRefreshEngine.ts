import { NormalizedQuote, QuoteRefreshConfig, RefreshState, RefreshTrigger } from '../types/quote.types';
import { EventEmitter } from 'events';

/**
 * Canonical asset identifier used for registry validation and native/wrapped-native
 * normalization. Native tokens are represented as `<chain>:native` and wrapped-native
 * tokens are collapsed onto the same canonical key so that a route cannot silently
 * swap between native and wrapped representations.
 */
export interface SupportedAsset {
  chainId: string | number;
  symbol: string;
  address?: string;
  isNative?: boolean;
  isWrappedNative?: boolean;
  decimals?: number;
}

export interface SupportedAssetRegistry {
  isSupported(chainId: string | number, asset: string): boolean;
  normalize(chainId: string | number, asset: string): string;
}

export interface QuoteRefreshTelemetryEvent {
  type: 'refresh-start' | 'refresh-complete' | 'refresh-error' | 'provider-timeout' | 'quote-rejected';
  timestamp: number;
  trigger?: string;
  attempt?: number;
  provider?: string;
  reason?: string;
  quoteCount?: number;
  durationMs?: number;
}

export interface QuoteRefreshEngineOptions {
  /** Hard upper bound for a single provider call (ms). */
  providerTimeoutMs?: number;
  /** Hard upper bound for the entire refresh cycle including retries (ms). */
  refreshTimeoutMs?: number;
  /** Maximum age of a quote before it is considered stale (ms). */
  maxQuoteAgeMs?: number;
  /** Supported chain/asset registry used to validate every hop. */
  registry?: SupportedAssetRegistry;
  /** Optional telemetry sink. Must never receive secrets. */
  onTelemetry?: (event: QuoteRefreshTelemetryEvent) => void;
}

const DEFAULT_PROVIDER_TIMEOUT_MS = 5000;
const DEFAULT_REFRESH_TIMEOUT_MS = 15000;
const DEFAULT_MAX_QUOTE_AGE_MS = 60000;

export class QuoteRefreshEngine extends EventEmitter {
  private refreshInterval: NodeJS.Timeout | null = null;
  private config: Required<QuoteRefreshConfig>;
  private options: Required<Omit<QuoteRefreshEngineOptions, 'registry' | 'onTelemetry'>> & {
    registry?: SupportedAssetRegistry;
    onTelemetry?: (event: QuoteRefreshTelemetryEvent) => void;
  };
  private state: RefreshState = {
    isRefreshing: false,
    lastRefreshed: null,
    error: null,
    retryCount: 0,
    quotes: []
  };
  
  private abortController: AbortController | null = null;
  private refreshQueue: Promise<void>[] = [];
  private lastParams: Record<string, any> = {};

  constructor(
    private fetchQuotesFn: (params: any, options?: { signal?: AbortSignal }) => Promise<NormalizedQuote[]>,
    config: QuoteRefreshConfig = {},
    options: QuoteRefreshEngineOptions = {}
  ) {
    super();
    
    // Default configuration
    this.config = {
      intervalMs: 15000,
      autoRefresh: true,
      maxRetries: 3,
      retryDelayMs: 1000,
      onRefresh: () => {},
      onError: () => {},
      onRefreshStart: () => {},
      onRefreshEnd: () => {},
      ...config
    };

    this.options = {
      providerTimeoutMs: options.providerTimeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS,
      refreshTimeoutMs: options.refreshTimeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS,
      maxQuoteAgeMs: options.maxQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS,
      registry: options.registry,
      onTelemetry: options.onTelemetry
    };
  }

  /**
   * Initialize the refresh engine with parameters
   */
  public initialize(params: Record<string, any>): void {
    this.lastParams = params;
    
    if (this.config.autoRefresh) {
      this.startAutoRefresh();
    }
  }

  /**
   * Start auto-refresh interval
   */
  public startAutoRefresh(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
    }

    this.refreshInterval = setInterval(() => {
      this.refresh({
        type: 'interval',
        timestamp: Date.now()
      });
    }, this.config.intervalMs);

    // Trigger immediate first refresh
    this.refresh({
      type: 'interval',
      timestamp: Date.now()
    });
  }

  /**
   * Stop auto-refresh
   */
  public stopAutoRefresh(): void {
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
  }

  /**
   * Manual refresh trigger
   */
  public async refresh(trigger: RefreshTrigger): Promise<NormalizedQuote[]> {
    // Debounce: if already refreshing, queue this refresh
    if (this.state.isRefreshing) {
      return new Promise((resolve) => {
        this.once('refresh-complete', (quotes: NormalizedQuote[]) => {
          resolve(quotes);
        });
      });
    }

    // Check if parameters changed significantly (avoid unnecessary refreshes)
    if (trigger.type === 'parameter-change' && !this.hasSignificantChange(trigger.params)) {
      return this.state.quotes;
    }

    this.abortController = new AbortController();

    try {
      this.setState({
        ...this.state,
        isRefreshing: true,
        error: null
      });

      const startedAt = Date.now();
      this.config.onRefreshStart();
      this.emit('refresh-start');
      this.emitTelemetry({ type: 'refresh-start', timestamp: startedAt, trigger: trigger.type });

      // Fetch quotes with retry logic, bounded by the overall refresh timeout
      const quotes = await this.fetchWithRetry(trigger);

      this.setState({
        ...this.state,
        isRefreshing: false,
        lastRefreshed: new Date(),
        error: null,
        retryCount: 0,
        quotes
      });

      this.config.onRefresh(quotes);
      this.emit('refresh-complete', quotes);
      this.emitTelemetry({
        type: 'refresh-complete',
        timestamp: Date.now(),
        trigger: trigger.type,
        quoteCount: quotes.length,
        durationMs: Date.now() - startedAt
      });

      return quotes;

    } catch (error) {
      this.setState({
        ...this.state,
        isRefreshing: false,
        error: error as Error
      });

      this.config.onError(error as Error);
      this.emit('refresh-error', error);
      this.emitTelemetry({
        type: 'refresh-error',
        timestamp: Date.now(),
        trigger: trigger.type,
        reason: this.sanitizeReason(error)
      });

      // Fail closed: never return stale/unsafe quotes as a silent fallback.
      throw error;

    } finally {
      this.config.onRefreshEnd();
      this.emit('refresh-end');
      this.abortController = null;
    }
  }

  /**
   * Fetch with retry logic. Every provider call is bounded by a per-call timeout
   * and the whole cycle is bounded by the refresh timeout. On failure we fail
   * closed rather than selecting an unsafe fallback route.
   */
  private async fetchWithRetry(trigger: RefreshTrigger): Promise<NormalizedQuote[]> {
    let lastError: Error | null = null;
    const cycleDeadline = Date.now() + this.options.refreshTimeoutMs;
    
    for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
      const remaining = cycleDeadline - Date.now();
      if (remaining <= 0) {
        lastError = new Error('Quote refresh timed out');
        break;
      }

      try {
        // Update parameters if this is a parameter change trigger
        const params = trigger.type === 'parameter-change' 
          ? { ...this.lastParams, ...trigger.params }
          : this.lastParams;

        const quotes = await this.fetchWithTimeout(params, Math.min(this.options.providerTimeoutMs, remaining));

        // Validate quotes against registry, canonical assets, freshness and shape
        const validQuotes = this.validateQuotes(quotes);

        if (validQuotes.length === 0) {
          throw new Error('No valid quotes available from provider');
        }

        return validQuotes;

      } catch (error) {
        lastError = error as Error;
        
        if (attempt < this.config.maxRetries) {
          // Exponential backoff, bounded by the cycle deadline
          const delay = this.config.retryDelayMs * Math.pow(2, attempt - 1);
          if (Date.now() + delay >= cycleDeadline) {
            break;
          }
          await new Promise(resolve => setTimeout(resolve, delay));
          
          this.setState({
            ...this.state,
            retryCount: attempt
          });
          
          this.emit('retry-attempt', { attempt, error });
        }
      }
    }

    throw lastError || new Error('Failed to fetch quotes after retries');
  }

  /**
   * Invoke the provider with a hard timeout and abort signal.
   */
  private async fetchWithTimeout(
    params: Record<string, any>,
    timeoutMs: number
  ): Promise<NormalizedQuote[]> {
    const controller = new AbortController();
    const parentSignal = this.abortController?.signal;

    const onParentAbort = () => controller.abort();
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort();
      } else {
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }

    let timer: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        this.emitTelemetry({
          type: 'provider-timeout',
          timestamp: Date.now(),
          reason: 'provider-timeout'
        });
        reject(new Error('Quote provider timed out'));
      }, timeoutMs);
    });

    try {
      return await Promise.race([
        this.fetchQuotesFn(params, { signal: controller.signal }),
        timeoutPromise
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  /**
   * Check if parameters changed significantly
   */
  private hasSignificantChange(newParams?: Record<string, any>): boolean {
    if (!newParams) return false;
    
    const significantParams = ['amount', 'sourceChain', 'destinationChain', 'sourceToken', 'destinationToken'];
    
    for (const param of significantParams) {
      if (this.lastParams[param] !== newParams[param]) {
        return true;
      }
    }
    
    return false;
  }

  /**
   * Validate quotes data structure, freshness, registry support and canonical
   * asset normalization. Malformed, stale or unsupported quotes are rejected
   * (never silently selected as a fallback route).
   */
  private validateQuotes(quotes: NormalizedQuote[]): NormalizedQuote[] {
    if (!Array.isArray(quotes)) {
      throw new Error('Malformed provider response: expected an array of quotes');
    }

    const now = Date.now();
    const valid: NormalizedQuote[] = [];

    for (const quote of quotes) {
      const rejection = this.getRejectionReason(quote, now);
      if (rejection) {
        this.emitTelemetry({
          type: 'quote-rejected',
          timestamp: now,
          provider: quote && typeof quote.bridgeName === 'string' ? quote.bridgeName : undefined,
          reason: rejection
        });
        continue;
      }
      valid.push(this.normalizeQuote(quote));
    }

    return valid;
  }

  /**
   * Returns a sanitized rejection reason, or null if the quote is acceptable.
   */
  private getRejectionReason(quote: NormalizedQuote, now: number): string | null {
    if (!quote || typeof quote !== 'object') {
      return 'malformed-quote';
    }
    if (!quote.id || !quote.bridgeName || !quote.outputAmount) {
      return 'missing-required-fields';
    }
    if (typeof quote.outputAmount !== 'string' && typeof quote.outputAmount !== 'number') {
      return 'invalid-output-amount';
    }
    if (Number(quote.outputAmount) <= 0 || Number.isNaN(Number(quote.outputAmount))) {
      return 'non-positive-output-amount';
    }

    // Freshness / validity window
    const expiresAt = (quote as any).expiresAt ?? (quote as any).validUntil;
    if (expiresAt !== undefined) {
      const expiry = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
      if (Number.isNaN(expiry) || expiry <= now) {
        return 'stale-quote';
      }
    } else if ((quote as any).timestamp !== undefined) {
      const ts = typeof (quote as any).timestamp === 'number'
        ? (quote as any).timestamp
        : Date.parse(String((quote as any).timestamp));
      if (Number.isNaN(ts) || now - ts > this.options.maxQuoteAgeMs) {
        return 'stale-quote';
      }
    }

    // Registry validation for every hop
    if (this.options.registry) {
      const hops = this.extractHops(quote);
      for (const hop of hops) {
        if (!this.options.registry.isSupported(hop.chainId, hop.asset)) {
          return 'unsupported-asset';
        }
      }
    }

    return null;
  }

  /**
   * Extract chain/asset hops from a quote for registry validation.
   */
  private extractHops(quote: NormalizedQuote): Array<{ chainId: string | number; asset: string }> {
    const hops: Array<{ chainId: string | number; asset: string }> = [];
    const q = quote as any;

    if (q.sourceChain !== undefined && q.sourceToken !== undefined) {
      hops.push({ chainId: q.sourceChain, asset: q.sourceToken });
    }
    if (q.destinationChain !== undefined && q.destinationToken !== undefined) {
      hops.push({ chainId: q.destinationChain, asset: q.destinationToken });
    }
    if (Array.isArray(q.hops)) {
      for (const hop of q.hops) {
        if (hop && hop.chainId !== undefined && hop.asset !== undefined) {
          hops.push({ chainId: hop.chainId, asset: hop.asset });
        }
      }
    }
    return hops;
  }

  /**
   * Normalize native/wrapped-native asset identifiers on a quote so downstream
   * consumers see a single canonical representation.
   */
  private normalizeQuote(quote: NormalizedQuote): NormalizedQuote {
    if (!this.options.registry) return quote;
    const q = quote as any;
    const normalized: any = { ...q };

    if (q.sourceChain !== undefined && q.sourceToken !== undefined) {
      normalized.sourceToken = this.options.registry.normalize(q.sourceChain, q.sourceToken);
    }
    if (q.destinationChain !== undefined && q.destinationToken !== undefined) {
      normalized.destinationToken = this.options.registry.normalize(q.destinationChain, q.destinationToken);
    }
    if (Array.isArray(q.hops)) {
      normalized.hops = q.hops.map((hop: any) =>
        hop && hop.chainId !== undefined && hop.asset !== undefined
          ? { ...hop, asset: this.options.registry!.normalize(hop.chainId, hop.asset) }
          : hop
      );
    }
    return normalized as NormalizedQuote;
  }

  /**
   * Emit sanitized telemetry (never includes secrets or raw provider payloads).
   */
  private emitTelemetry(event: QuoteRefreshTelemetryEvent): void {
    if (this.options.onTelemetry) {
      this.options.onTelemetry(event);
    }
    this.emit('telemetry', event);
  }

  private sanitizeReason(error: unknown): string {
    if (error instanceof Error) {
      if (/timeout|timed out/i.test(error.message)) return 'timeout';
      if (/abort/i.test(error.message)) return 'aborted';
      if (/malformed/i.test(error.message)) return 'malformed-response';
      if (/valid quotes/i.test(error.message)) return 'no-valid-quotes';
    }
    return 'provider-error';
  }

  /**
   * Update engine state
   */
  private setState(newState: RefreshState): void {
    this.state = newState;
    this.emit('state-change', this.state);
  }

  /**
   * Get current state
   */
  public getState(): RefreshState {
    return { ...this.state };
  }

  /**
   * Update configuration
   */
  public updateConfig(config: Partial<QuoteRefreshConfig>): void {
    this.config = {
      ...this.config,
      ...config
    };

    // Restart auto-refresh if interval changed
    if (config.intervalMs && this.config.autoRefresh) {
      this.startAutoRefresh();
    }
  }

  /**
   * Clean up resources
   */
  public destroy(): void {
    this.stopAutoRefresh();
    
    if (this.abortController) {
      this.abortController.abort();
    }
    
    this.refreshQueue = [];
    this.removeAllListeners();
  }
}