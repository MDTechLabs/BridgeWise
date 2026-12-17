import { NormalizedQuote, QuoteRefreshConfig, RefreshState, RefreshTrigger } from '../types/quote.types';
import { EventEmitter } from 'events';

export interface SupportedAssetRegistry {
  isSupported(chainId: string | number, asset: string): boolean;
  normalize(chainId: string | number, asset: string): string;
}

export interface QuoteRefreshTelemetry {
  triggerType: RefreshTrigger['type'] | 'cache-read';
  attempt: number;
  durationMs: number;
  quoteCount: number;
  expiredCount: number;
  rejectedCount: number;
  outcome: 'success' | 'failure' | 'stale-rejected';
  errorCode?: string;
}

export class QuoteRefreshEngine extends EventEmitter {
  private refreshInterval: NodeJS.Timeout | null = null;
  private config: Required<QuoteRefreshConfig>;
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
  private lastTelemetry: QuoteRefreshTelemetry | null = null;
  private telemetry: RouteTelemetryEvent[] = [];

  constructor(
    private fetchQuotesFn: (params: any, options?: { signal: AbortSignal }) => Promise<NormalizedQuote[]>,
    config: QuoteRefreshConfig = {},
    private readonly options: { registry?: SupportedAssetRegistry; refreshTimeoutMs?: number } = {}
  ) {
    super();
    
    // Default configuration
    this.config = {
      intervalMs: 15000,
      autoRefresh: true,
      maxRetries: 3,
      retryDelayMs: 1000,
      fetchTimeoutMs: 10000,
      quoteTtlMs: 30000,
      maxQuoteAgeMs: 60000,
      supportedIntermediaryTokens: [],
      onRefresh: () => {},
      onError: () => {},
      onRefreshStart: () => {},
      onRefreshEnd: () => {},
      ...config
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
      // Never serve cached quotes that have expired; force a fresh fetch instead.
      const cached = this.getValidCachedQuotes();
      if (cached.length > 0) {
        return cached;
      }
    }

    this.abortController = new AbortController();
    const startedAt = Date.now();
    const configuredBudget = this.options.refreshTimeoutMs ?? 15_000;
    const deadline = startedAt + (Number.isFinite(configuredBudget) ? Math.max(1, Math.min(configuredBudget, 60_000)) : 15_000);
    const decisionInputs = this.buildTelemetryInputs(trigger);

    try {
      this.setState({
        ...this.state,
        isRefreshing: true,
        error: null
      });

      this.config.onRefreshStart();
      this.emit('refresh-start');

      // Fetch quotes with retry logic
      const quotes = await this.fetchWithRetry(trigger, deadline);

      this.setState({
        ...this.state,
        isRefreshing: false,
        lastRefreshed: new Date(),
        error: null,
        retryCount: 0,
        quotes
      });

      this.recordTelemetry({
        ...decisionInputs,
        triggerType: trigger.type,
        selectedRouteIds: quotes.map(q => q.id),
        attempt: this.state.retryCount + 1,
        durationMs: Date.now() - startedAt,
        quoteCount: quotes.length,
        expiredCount: 0,
        rejectedCount: 0,
        outcome: 'success'
      });

      this.config.onRefresh(quotes);
      this.emit('refresh-complete', quotes);

      return quotes;

    } catch (error) {
      // Fail closed: clear cached quotes so stale data is never served.
      this.setState({
        ...this.state,
        isRefreshing: false,
        error: error as Error,
        quotes: []
      });

      this.recordTelemetry({
        ...decisionInputs,
        errorMessage: this.sanitizeErrorMessage(error as Error),
        triggerType: trigger.type,
        attempt: this.state.retryCount + 1,
        durationMs: Date.now() - startedAt,
        quoteCount: 0,
        expiredCount: 0,
        rejectedCount: 0,
        outcome: 'failure',
        errorCode: (error as Error)?.name || 'QuoteRefreshError'
      });

      this.config.onError(error as Error);
      this.emit('refresh-error', error);

      throw error;

    } finally {
      this.config.onRefreshEnd();
      this.emit('refresh-end');
      this.abortController = null;
    }
  }

  /**
   * Return cached quotes only if they are still valid (not expired and matching
   * the current chain/asset parameters). Expired entries are rejected on read.
   */
  public getValidCachedQuotes(): NormalizedQuote[] {
    const now = Date.now();
    const valid: NormalizedQuote[] = [];
    let expiredCount = 0;
    let rejectedCount = 0;

    for (const quote of this.state.quotes) {
      if (!this.isQuoteFresh(quote, now)) {
        expiredCount++;
        continue;
      }
      if (!this.matchesCurrentParams(quote) || !this.isQuoteSupported(quote)) {
        rejectedCount++;
        continue;
      }
      valid.push(quote);
    }

    if (expiredCount > 0 || rejectedCount > 0) {
      this.recordTelemetry({
        triggerType: 'cache-read',
        attempt: 0,
        durationMs: 0,
        quoteCount: valid.length,
        expiredCount,
        rejectedCount,
        outcome: valid.length > 0 ? 'success' : 'stale-rejected'
      });
    }

    return valid;
  }

  /**
   * Determine whether a quote is still within its validity window.
   */
  private isQuoteFresh(quote: NormalizedQuote, now: number = Date.now()): boolean {
    const expiresAt = quote.validity?.expiresAt ?? quote.validityWindow?.validUntil ?? quote.expiresAt;
    if (expiresAt !== undefined && expiresAt !== null) {
      const expiryMs = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
      if (!Number.isFinite(expiryMs) || expiryMs <= now) {
        return false;
      }
    }

    // Fall back to the configured TTL relative to the last refresh.
    const issuedAt = quote.validity?.issuedAt ?? quote.validityWindow?.issuedAt ?? quote.issuedAt ?? quote.timestamp;
    const freshnessStart = issuedAt ?? (this.state.quotes.includes(quote) ? this.state.lastRefreshed?.getTime() : undefined);
    if (freshnessStart !== undefined) {
      const age = now - freshnessStart;
      if (!Number.isFinite(age) || age < 0 || age > this.config.quoteTtlMs) {
        return false;
      }
    }

    return true;
  }

  /**
   * Revalidate a cached quote against the current chain/asset parameters.
   */
  private matchesCurrentParams(quote: NormalizedQuote): boolean {
    const q = quote as any;
    const checks: Array<[string, any]> = [
      ['sourceChain', q.sourceChain],
      ['destinationChain', q.destinationChain],
      ['sourceToken', q.sourceToken],
      ['destinationToken', q.destinationToken]
    ];

    for (const [key, value] of checks) {
      if (value !== undefined && this.lastParams[key] !== undefined && value !== this.lastParams[key]) {
        return false;
      }
    }

    return true;
  }

  /**
   * Build telemetry inputs without exposing secrets or raw provider payloads.
   */
  private buildTelemetryInputs(trigger: RefreshTrigger): RouteTelemetryEvent {
    const params = trigger.type === 'parameter-change'
      ? { ...this.lastParams, ...trigger.params }
      : this.lastParams;

    return {
      timestamp: Date.now(),
      triggerType: trigger.type,
      amount: params.amount,
      sourceChain: params.sourceChain,
      destinationChain: params.destinationChain,
      sourceToken: params.sourceToken,
      destinationToken: params.destinationToken
    };
  }

  public getTelemetry(): RouteTelemetryEvent[] {
    return this.telemetry.map(e => ({ ...e }));
  }

  private sanitizeErrorMessage(error: Error): string {
    if (!error || !error.message) return 'Unknown error';
    // Strip anything that looks like a secret/token/URL credential
    return error.message
      .replace(/(https?:\/\/)[^\s@]+@/gi, '$1[redacted]@')
      .replace(/(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
      .slice(0, 256);
  }

  /**
   * Fetch with retry logic
   */
  private async fetchWithRetry(trigger: RefreshTrigger, deadline: number): Promise<NormalizedQuote[]> {
    let lastError: Error | null = null;
    
    for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
      if (this.abortController?.signal.aborted || Date.now() >= deadline) break;
      try {
        // Update parameters if this is a parameter change trigger
        const params = trigger.type === 'parameter-change' 
          ? { ...this.lastParams, ...trigger.params }
          : this.lastParams;

        const quotes = await this.fetchWithTimeout(params, deadline - Date.now());

        // Validate and sanitize quotes; reject unsafe/malformed responses
        const sanitized = this.validateQuotes(quotes);

        // Reject expired quotes returned by providers; fail closed if none are usable.
        const freshQuotes = this.filterFreshQuotes(sanitized);
        if (freshQuotes.length === 0) {
          throw new Error('No valid, unexpired quotes returned by providers');
        }

        const registry = this.options.registry;
        return registry ? freshQuotes.map(quote => ({
          ...quote,
          sourceToken: registry.normalize(quote.sourceChain, quote.sourceToken),
          destinationToken: registry.normalize(quote.destinationChain, quote.destinationToken),
        })) : freshQuotes;

      } catch (error) {
        lastError = error as Error;

        // Do not retry on abort/timeout or validation failures that indicate unsafe data
        if (lastError.name === 'QuoteFetchTimeoutError' || lastError.name === 'AbortError') {
          throw lastError;
        }
        if (lastError.name === 'QuoteValidationError') {
          throw lastError;
        }

        if (attempt < this.config.maxRetries) {
          // Exponential backoff
          const delay = this.config.retryDelayMs * Math.pow(2, attempt - 1);
          if (delay >= deadline - Date.now()) break;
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
   * Bound provider fetch time with an explicit timeout so a hung provider
   * cannot stall refresh indefinitely.
   */
  private async fetchWithTimeout(params: Record<string, any>, remainingMs: number): Promise<NormalizedQuote[]> {
    const timeoutMs = Math.min(this.config.fetchTimeoutMs || remainingMs, remainingMs);
    const timeoutController = new AbortController();
    const externalSignal = this.abortController?.signal;

    const onExternalAbort = () => timeoutController.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        timeoutController.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let timeoutHandle: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(() => {
        timeoutController.abort();
        const error = new Error(`Quote fetch timed out after ${timeoutMs}ms`);
        error.name = 'QuoteFetchTimeoutError';
        reject(error);
      }, timeoutMs);
    });

    try {
      const fetchPromise = this.fetchQuotesFn(params, {
        signal: timeoutController.signal
      });
      return await Promise.race([fetchPromise, timeoutPromise]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * Filter out expired quotes from a provider response.
   */
  private filterFreshQuotes(quotes: NormalizedQuote[]): NormalizedQuote[] {
    const now = Date.now();
    return quotes.filter(quote => this.isQuoteFresh(quote, now) && this.isQuoteSupported(quote));
  }

  /**
   * Check if parameters changed significantly
   */
  private isQuoteSupported(quote: NormalizedQuote): boolean {
    const registry = this.options.registry;
    if (!registry) return true;
    if (!registry.isSupported(quote.sourceChain, quote.sourceToken) ||
        !registry.isSupported(quote.destinationChain, quote.destinationToken)) {
      return false;
    }

    const route = quote.routeIdentity;
    return !route || (Array.isArray(route.hops) && route.hops.every(hop =>
      typeof hop === "object" && hop?.sourceAsset && hop?.destinationAsset &&
      registry.isSupported(hop.sourceAsset.chainId, hop.sourceAsset.address) &&
      registry.isSupported(hop.destinationAsset.chainId, hop.destinationAsset.address)
    ));
  }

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
   * Validate and sanitize quotes data structure.
   * Rejects malformed quotes, unsupported intermediary tokens, and stale validity windows.
   * Never silently falls back to unsafe routes.
   */
  private validateQuotes(quotes: NormalizedQuote[]): NormalizedQuote[] {
    if (!Array.isArray(quotes)) {
      const err = new Error('Invalid provider response: expected an array of quotes');
      err.name = 'QuoteValidationError';
      throw err;
    }

    const now = Date.now();
    const supportedIntermediaries = new Set(
      (this.config.supportedIntermediaryTokens || []).map(t => String(t).toLowerCase())
    );

    const sanitized: NormalizedQuote[] = [];

    for (const quote of quotes) {
      if (!quote || typeof quote !== 'object') {
        const err = new Error('Invalid quote format: quote is not an object');
        err.name = 'QuoteValidationError';
        throw err;
      }

      if (!quote.id || !quote.bridgeName || !quote.outputAmount) {
        const err = new Error('Invalid quote format: missing required fields');
        err.name = 'QuoteValidationError';
        throw err;
      }

      // Validate output amount is a positive finite number
      const outputAmount = Number(quote.outputAmount);
      if (!Number.isFinite(outputAmount) || outputAmount <= 0) {
        const err = new Error(`Invalid quote format: invalid outputAmount for quote ${quote.id}`);
        err.name = 'QuoteValidationError';
        throw err;
      }

      // Reject unsupported intermediary tokens
      const intermediaries = (quote as any).intermediaryTokens;
      if (Array.isArray(intermediaries)) {
        for (const token of intermediaries) {
          const normalized = String(token).toLowerCase();
          if (!supportedIntermediaries.has(normalized)) {
            const err = new Error(
              `Unsupported intermediary token "${token}" in quote ${quote.id}`
            );
            err.name = 'QuoteValidationError';
            throw err;
          }
        }
      }

      // Reject stale quotes based on validity window
      const expiresAt = quote.validity?.expiresAt ?? quote.validityWindow?.validUntil ?? quote.expiresAt;
      if (expiresAt !== undefined && expiresAt !== null) {
        const expiry = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
        if (!Number.isFinite(expiry) || expiry <= now) {
          const err = new Error(`Stale quote ${quote.id}: validity window expired`);
          err.name = 'QuoteValidationError';
          throw err;
        }
      }

      const updatedAt = (quote as any).updatedAt;
      if (updatedAt !== undefined && updatedAt !== null) {
        const updated = typeof updatedAt === 'number' ? updatedAt : Date.parse(String(updatedAt));
        if (Number.isFinite(updated) && now - updated > this.config.maxQuoteAgeMs) {
          const err = new Error(`Stale quote ${quote.id}: exceeds max quote age`);
          err.name = 'QuoteValidationError';
          throw err;
        }
      }

      sanitized.push(quote);
    }

    return sanitized;
  }

  /**
   * Record sanitized refresh telemetry (no secrets or raw params).
   */
  private recordTelemetry(telemetry: QuoteRefreshTelemetry & Partial<RouteTelemetryEvent>): void {
    this.telemetry.push({ timestamp: Date.now(), ...telemetry });
    if (this.telemetry.length > 100) this.telemetry.shift();
    this.lastTelemetry = telemetry;
    this.emit('telemetry', telemetry);
  }

  /**
   * Get the most recent sanitized telemetry record.
   */
  public getLastTelemetry(): QuoteRefreshTelemetry | null {
    return this.lastTelemetry ? { ...this.lastTelemetry } : null;
  }

  /**
   * Update engine state
   */
  private setState(newState: RefreshState): void {
    this.state = newState;
    this.emit('state-change', this.state);
  }

  /**
   * Get current state. Cached quotes are filtered so expired entries are
   * never exposed to callers.
   */
  public getState(): RefreshState {
    return {
      ...this.state,
      quotes: this.getValidCachedQuotes()
    };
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
    this.lastTelemetry = null;
    this.telemetry = [];
    this.removeAllListeners();
  }
}

export interface RouteTelemetryEvent {
  timestamp: number;
  triggerType: string;
  amount?: any;
  sourceChain?: any;
  destinationChain?: any;
  sourceToken?: any;
  destinationToken?: any;
  outcome?: 'success' | 'failure' | 'stale-rejected';
  quoteCount?: number;
  selectedRouteIds?: string[];
  errorCode?: string;
  errorMessage?: string;
}
