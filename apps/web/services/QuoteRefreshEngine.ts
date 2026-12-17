import { NormalizedQuote, QuoteRefreshConfig, RefreshState, RefreshTrigger } from '../types/quote.types';
import { EventEmitter } from 'events';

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
  private timeoutHandle: NodeJS.Timeout | null = null;
  private telemetry: RouteTelemetryEvent[] = [];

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
      return this.state.quotes;
    }

    this.abortController = new AbortController();
    this.armFetchTimeout();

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
        ...decisionInputs,
        outcome: 'success',
        quoteCount: quotes.length,
        selectedRouteIds: quotes.map(q => q.id)
      });

      this.config.onRefresh(quotes);
      this.emit('refresh-complete', quotes);

      return quotes;

    } catch (error) {
      this.setState({
        ...this.state,
        isRefreshing: false,
        error: error as Error
      });

      this.recordTelemetry({
        ...decisionInputs,
        outcome: 'failure',
        errorCode: (error as Error)?.name || 'UnknownError',
        errorMessage: this.sanitizeErrorMessage(error as Error)
      });

      this.config.onError(error as Error);
      this.emit('refresh-error', error);

      throw error;

    } finally {
      this.clearFetchTimeout();
      this.config.onRefreshEnd();
      this.emit('refresh-end');
      this.abortController = null;
    }
  }

  /**
   * Arm a bounded timeout that aborts in-flight quote fetches.
   */
  private armFetchTimeout(): void {
    this.clearFetchTimeout();
    const timeoutMs = Math.max(1, this.config.fetchTimeoutMs);
    this.timeoutHandle = setTimeout(() => {
      if (this.abortController && !this.abortController.signal.aborted) {
        const err = new Error(`Quote fetch timed out after ${timeoutMs}ms`);
        err.name = 'QuoteFetchTimeoutError';
        this.abortController.abort(err);
      }
    }, timeoutMs);
  }

  private clearFetchTimeout(): void {
    if (this.timeoutHandle) {
      clearTimeout(this.timeoutHandle);
      this.timeoutHandle = null;
    }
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

  private recordTelemetry(event: RouteTelemetryEvent): void {
    this.telemetry.push(event);
    if (this.telemetry.length > 100) {
      this.telemetry.shift();
    }
    this.emit('telemetry', event);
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
  private async fetchWithRetry(trigger: RefreshTrigger): Promise<NormalizedQuote[]> {
    let lastError: Error | null = null;
    
    for (let attempt = 1; attempt <= this.config.maxRetries; attempt++) {
      try {
        // Update parameters if this is a parameter change trigger
        const params = trigger.type === 'parameter-change' 
          ? { ...this.lastParams, ...trigger.params }
          : this.lastParams;

        const quotes = await this.fetchQuotesFn(params, {
          signal: this.abortController?.signal
        });

        // Validate and sanitize quotes; reject unsafe/malformed responses
        const sanitized = this.validateQuotes(quotes);

        return sanitized;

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
      const expiresAt = (quote as any).expiresAt;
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
    this.clearFetchTimeout();

    if (this.abortController) {
      this.abortController.abort();
    }

    this.refreshQueue = [];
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
  outcome?: 'success' | 'failure';
  quoteCount?: number;
  selectedRouteIds?: string[];
  errorCode?: string;
  errorMessage?: string;
}