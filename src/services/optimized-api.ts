import axios, { AxiosRequestConfig, AxiosResponse, InternalAxiosRequestConfig } from 'axios';

// Cache configuration
interface CacheEntry<T> {
  data: T;
  timestamp: number;
  expiry: number;
}

// Extend axios config to include metadata
declare module 'axios' {
  interface InternalAxiosRequestConfig {
    metadata?: {
      startTime?: Date;
    };
  }
}

// Structured result for provider requests so callers can distinguish
// timeouts, aborts, malformed responses and transport errors without
// silently falling back to unsafe routes.
export type ProviderErrorKind =
  | 'timeout'
  | 'aborted'
  | 'malformed'
  | 'unsupported'
  | 'http'
  | 'network';

export interface ProviderError {
  kind: ProviderErrorKind;
  message: string;
  status?: number;
  retryable: boolean;
}

export type ProviderResult<T> =
  | { ok: true; data: T; durationMs: number; fromCache: boolean }
  | { ok: false; error: ProviderError; durationMs: number };

export interface ProviderRequestOptions {
  /** Hard upper bound for the request in milliseconds. */
  timeoutMs?: number;
  /** Optional external abort signal (e.g. user cancellation). */
  signal?: AbortSignal;
  /** Cache TTL in milliseconds. Defaults to service default. */
  cacheTime?: number;
  /**
   * Optional validator for untrusted provider payloads. Returning false
   * marks the response as malformed and prevents it from being cached.
   */
  validate?: (data: unknown) => boolean;
  /** Optional list of supported chain IDs to validate against. */
  supportedChainIds?: number[];
  /** Optional list of supported asset symbols/addresses to validate against. */
  supportedAssets?: string[];
}

const DEFAULT_PROVIDER_TIMEOUT_MS = 10_000;
const MAX_PROVIDER_TIMEOUT_MS = 30_000;

class OptimizedApiService {
  private cache = new Map<string, CacheEntry<any>>();
  private pendingRequests = new Map<string, Promise<any>>();
  private defaultCacheTime = 5 * 60 * 1000; // 5 minutes

  constructor() {
    // Setup axios interceptors for request/response optimization
    axios.interceptors.request.use(
      (config: InternalAxiosRequestConfig) => {
        // Add request timestamp for monitoring
        config.metadata = { startTime: new Date() };
        return config;
      },
      (error) => Promise.reject(error)
    );

    axios.interceptors.response.use(
      (response) => {
        // Log response time for performance monitoring
        const endTime = new Date();
        const duration = endTime.getTime() - (response.config.metadata?.startTime?.getTime() || 0);
        console.debug(`API call to ${response.config.url} took ${duration}ms`);
        return response;
      },
      (error) => Promise.reject(error)
    );
  }

  // Generate cache key from request config
  private getCacheKey(config: AxiosRequestConfig): string {
    const { method, url, params, data } = config;
    return `${method}-${url}-${JSON.stringify(params || {})}-${JSON.stringify(data || {})}`;
  }

  // Check if cache entry is valid
  private isCacheValid<T>(entry: CacheEntry<T>): boolean {
    return Date.now() - entry.timestamp < entry.expiry;
  }

  // Clamp timeout to a safe bounded range
  private resolveTimeout(timeoutMs?: number): number {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return DEFAULT_PROVIDER_TIMEOUT_MS;
    }
    return Math.min(timeoutMs, MAX_PROVIDER_TIMEOUT_MS);
  }

  // Validate untrusted provider payloads against registry constraints
  private validatePayload<T>(data: unknown, options: ProviderRequestOptions): { valid: boolean; kind?: ProviderErrorKind; reason?: string } {
    if (data === null || data === undefined) {
      return { valid: false, kind: 'malformed', reason: 'empty response payload' };
    }
    if (typeof data === 'string' && data.trim().length === 0) {
      return { valid: false, kind: 'malformed', reason: 'empty string payload' };
    }

    if (options.supportedChainIds && options.supportedChainIds.length > 0) {
      const chainId = (data as any)?.chainId;
      if (chainId !== undefined && !options.supportedChainIds.includes(Number(chainId))) {
        return { valid: false, kind: 'unsupported', reason: `unsupported chainId ${chainId}` };
      }
    }

    if (options.supportedAssets && options.supportedAssets.length > 0) {
      const asset = (data as any)?.asset ?? (data as any)?.token ?? (data as any)?.symbol;
      if (asset !== undefined && !options.supportedAssets.includes(String(asset))) {
        return { valid: false, kind: 'unsupported', reason: `unsupported asset ${asset}` };
      }
    }

    if (options.validate) {
      try {
        if (!options.validate(data)) {
          return { valid: false, kind: 'malformed', reason: 'payload failed validator' };
        }
      } catch (err) {
        return { valid: false, kind: 'malformed', reason: `validator threw: ${(err as Error).message}` };
      }
    }

    return { valid: true };
  }

  // Classify axios errors into structured provider errors
  private classifyError(error: any): ProviderError {
    const code = error?.code;
    const status = error?.response?.status;

    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(error?.message || '')) {
      return { kind: 'timeout', message: 'provider request timed out', status, retryable: true };
    }
    if (code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.name === 'AbortError') {
      return { kind: 'aborted', message: 'provider request aborted', status, retryable: false };
    }
    if (status && status >= 400) {
      return {
        kind: 'http',
        message: `provider responded with HTTP ${status}`,
        status,
        retryable: status >= 500 || status === 429,
      };
    }
    return { kind: 'network', message: error?.message || 'provider network error', status, retryable: true };
  }

  // Request deduplication and caching
  async request<T = any>(config: AxiosRequestConfig, cacheTime?: number): Promise<T> {
    const cacheKey = this.getCacheKey(config);
    const effectiveCacheTime = cacheTime || this.defaultCacheTime;

    // Check cache first
    const cached = this.cache.get(cacheKey);
    if (cached && this.isCacheValid(cached)) {
      console.debug(`Cache hit for ${cacheKey}`);
      return cached.data;
    }

    // Check if request is already pending (deduplication)
    const pending = this.pendingRequests.get(cacheKey);
    if (pending) {
      console.debug(`Request deduplication for ${cacheKey}`);
      return pending;
    }

    // Make the request
    const requestPromise = axios(config).then((response: AxiosResponse<T>) => {
      const data = response.data;
      
      // Cache the response
      this.cache.set(cacheKey, {
        data,
        timestamp: Date.now(),
        expiry: effectiveCacheTime,
      });

      // Clean up pending request
      this.pendingRequests.delete(cacheKey);
      
      return data;
    }).catch((error) => {
      // Clean up pending request on error
      this.pendingRequests.delete(cacheKey);
      throw error;
    });

    // Store pending request
    this.pendingRequests.set(cacheKey, requestPromise);

    return requestPromise;
  }

  /**
   * Provider request with bounded timeout, abort support, payload validation
   * and structured error results. Never caches malformed/unsupported payloads
   * and never throws, so callers must explicitly handle failures instead of
   * silently falling back to unsafe routes.
   */
  async providerRequest<T = any>(
    config: AxiosRequestConfig,
    options: ProviderRequestOptions = {}
  ): Promise<ProviderResult<T>> {
    const start = Date.now();
    const timeoutMs = this.resolveTimeout(options.timeoutMs);
    const cacheKey = this.getCacheKey(config);
    const effectiveCacheTime = options.cacheTime ?? this.defaultCacheTime;

    // Serve from cache only if still valid
    if (effectiveCacheTime > 0) {
      const cached = this.cache.get(cacheKey);
      if (cached && this.isCacheValid(cached)) {
        const validation = this.validatePayload<T>(cached.data, options);
        if (validation.valid) {
          return { ok: true, data: cached.data, durationMs: Date.now() - start, fromCache: true };
        }
        // Evict invalid cached payloads
        this.cache.delete(cacheKey);
      }
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        return {
          ok: false,
          error: { kind: 'aborted', message: 'provider request aborted', retryable: false },
          durationMs: Date.now() - start,
        };
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    try {
      const response = await axios({
        ...config,
        timeout: timeoutMs,
        signal: controller.signal,
      });

      const validation = this.validatePayload<T>(response.data, options);
      if (!validation.valid) {
        return {
          ok: false,
          error: {
            kind: validation.kind || 'malformed',
            message: validation.reason || 'malformed provider response',
            retryable: false,
          },
          durationMs: Date.now() - start,
        };
      }

      if (effectiveCacheTime > 0) {
        this.cache.set(cacheKey, {
          data: response.data,
          timestamp: Date.now(),
          expiry: effectiveCacheTime,
        });
      }

      return { ok: true, data: response.data, durationMs: Date.now() - start, fromCache: false };
    } catch (error: any) {
      if (timedOut) {
        return {
          ok: false,
          error: { kind: 'timeout', message: `provider request timed out after ${timeoutMs}ms`, retryable: true },
          durationMs: Date.now() - start,
        };
      }
      return {
        ok: false,
        error: this.classifyError(error),
        durationMs: Date.now() - start,
      };
    } finally {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  // Batch multiple requests
  async batchRequest<T = any>(requests: Array<{
    config: AxiosRequestConfig;
    cacheTime?: number;
  }>): Promise<T[]> {
    const results = await Promise.allSettled(
      requests.map(req => this.request<T>(req.config, req.cacheTime))
    );

    return results.map((result, index) => {
      if (result.status === 'fulfilled') {
        return result.value;
      } else {
        console.error(`Batch request ${index} failed:`, result.reason);
        throw result.reason;
      }
    });
  }

  // Clear cache
  clearCache(pattern?: string): void {
    if (pattern) {
      // Clear cache entries matching pattern
      for (const key of this.cache.keys()) {
        if (key.includes(pattern)) {
          this.cache.delete(key);
        }
      }
    } else {
      // Clear all cache
      this.cache.clear();
    }
  }

  // Get cache statistics
  getCacheStats(): { size: number; pendingRequests: number } {
    return {
      size: this.cache.size,
      pendingRequests: this.pendingRequests.size,
    };
  }

  // Preload data
  async preload<T = any>(config: AxiosRequestConfig, cacheTime?: number): Promise<void> {
    try {
      await this.request<T>(config, cacheTime);
      console.debug(`Preloaded data for ${config.url}`);
    } catch (error) {
      console.error(`Failed to preload data for ${config.url}:`, error);
    }
  }

  // Optimized GET request
  async get<T = any>(url: string, config?: AxiosRequestConfig, cacheTime?: number): Promise<T> {
    return this.request<T>({ ...config, method: 'GET', url }, cacheTime);
  }

  // Optimized POST request
  async post<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T> {
    // POST requests are not cached by default
    return this.request<T>({ ...config, method: 'POST', url, data }, 0);
  }

  // Optimized PUT request
  async put<T = any>(url: string, data?: any, config?: AxiosRequestConfig): Promise<T> {
    // PUT requests are not cached by default
    return this.request<T>({ ...config, method: 'PUT', url, data }, 0);
  }

  // Optimized DELETE request
  async delete<T = any>(url: string, config?: AxiosRequestConfig): Promise<T> {
    // DELETE requests are not cached by default
    return this.request<T>({ ...config, method: 'DELETE', url }, 0);
  }
}

// Create singleton instance
export const optimizedApi = new OptimizedApiService();

// Export types
export type { CacheEntry };

// Added a placeholder comment to trigger GitHub PR detection
