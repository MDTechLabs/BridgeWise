import { NormalizedQuote, QuoteRefreshConfig, RefreshState, RefreshTrigger } from '../types/quote.types';
import { EventEmitter } from 'events';

export interface QuoteRefreshTelemetry {
  triggerType: RefreshTrigger['type'];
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

  constructor(
    private fetchQuotesFn: (params: any) => Promise<NormalizedQuote[]>,
    config: QuoteRefreshConfig = {}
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

    try {
      this.setState({
        ...this.state,
        isRefreshing: true,
        error: null
      });

      this.config.onRefreshStart();
      this.emit('refresh-start');

      // Fetch quotes with retry logic
      const quotes = await this.fetchWithRetry(trigger);

      this.setState({
        ...this.state,
        isRefreshing: false,
        lastRefreshed: new Date(),
        error: null,
        retryCount: 0,
        quotes
      });

      this.recordTelemetry({
        triggerType: trigger.type,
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
      if (!this.matchesCurrentParams(quote)) {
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
    const expiresAt = (quote as any).expiresAt;
    if (expiresAt !== undefined && expiresAt !== null) {
      const expiryMs = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
      if (!Number.isFinite(expiryMs) || expiryMs <= now) {
        return false;
      }
    }

    // Fall back to the configured TTL relative to the last refresh.
    if (this.state.lastRefreshed) {
      const age = now - this.state.lastRefreshed.getTime();
      if (age > this.config.quoteTtlMs) {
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
   * Fetch with retry logic
   */
  private async fetchWithRetry(trigger: RefreshTrigger): Promise<NormalizedQuote[]> {
    let lastError: Error | null = null;
    
    for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
      try {
        // Update parameters if this is a parameter change trigger
        const params = trigger.type === 'parameter-change' 
          ? { ...this.lastParams, ...trigger.params }
          : this.lastParams;

        const quotes = await this.fetchWithTimeout(params);

        // Validate quotes
        this.validateQuotes(quotes);

        // Reject expired quotes returned by providers; fail closed if none are usable.
        const freshQuotes = this.filterFreshQuotes(quotes);
        if (freshQuotes.length === 0) {
          throw new Error('No valid, unexpired quotes returned by providers');
        }

        return freshQuotes;

      } catch (error) {
        lastError = error as Error;
        
        if (attempt < this.config.maxRetries) {
          // Exponential backoff
          const delay = this.config.retryDelayMs * Math.pow(2, attempt - 1);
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
  private async fetchWithTimeout(params: Record<string, any>): Promise<NormalizedQuote[]> {
    const timeoutMs = this.config.fetchTimeoutMs;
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
        reject(new Error(`Quote fetch timed out after ${timeoutMs}ms`));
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
    return quotes.filter(quote => this.isQuoteFresh(quote, now));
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
   * Validate quotes data structure
   */
  private validateQuotes(quotes: NormalizedQuote[]): void {
    if (!Array.isArray(quotes)) {
      throw new Error('Invalid quote response: expected an array');
    }

    quotes.forEach(quote => {
      if (!quote || !quote.id || !quote.bridgeName || !quote.outputAmount) {
        throw new Error('Invalid quote format: missing required fields');
      }

      const expiresAt = (quote as any).expiresAt;
      if (expiresAt !== undefined && expiresAt !== null) {
        const expiryMs = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
        if (!Number.isFinite(expiryMs)) {
          throw new Error('Invalid quote format: malformed expiresAt');
        }
      }
    });
  }

  /**
   * Record sanitized refresh telemetry (no secrets or raw params).
   */
  private recordTelemetry(telemetry: QuoteRefreshTelemetry): void {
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
    this.removeAllListeners();
  }
}