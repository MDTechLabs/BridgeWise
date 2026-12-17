import { ethers } from 'ethers';

export interface ProviderNode {
  id: string;
  url: string;
  provider: ethers.JsonRpcProvider;
  healthScore: number;       // 0 to 100
  consecutiveFailures: number;
  lastFailureTime?: number;
  avgLatencyMs: number;
}

export interface FailoverConfig {
  maxConsecutiveFailures: number;
  cooldownPeriodMs: number;
  recoveryWeightBonus: number;
  /** Upper bound for any single RPC request issued through the manager. */
  requestTimeoutMs: number;
  /** Upper bound for the total time spent trying providers in one failover attempt. */
  totalTimeoutMs: number;
  /** Maximum number of providers tried in a single failover attempt. */
  maxAttempts: number;
}

export interface FailoverAttemptResult<T> {
  ok: boolean;
  value?: T;
  nodeId?: string;
  error?: string;
  attempts: number;
  elapsedMs: number;
  timedOut: boolean;
}

export interface FailoverTelemetryEvent {
  type: 'selection' | 'success' | 'failure' | 'exhausted' | 'rejected';
  nodeId?: string;
  reason?: string;
  attempts?: number;
  elapsedMs?: number;
  healthScore?: number;
  timestamp: number;
}

export interface ProviderValidationResult {
  valid: boolean;
  reason?: string;
}

export type ProviderValidator = (node: { id: string; url: string }) => ProviderValidationResult;

export class EVMProviderFailoverManager {
  private nodes: ProviderNode[] = [];
  private readonly config: FailoverConfig;
  private readonly validator?: ProviderValidator;
  private readonly telemetrySink?: (event: FailoverTelemetryEvent) => void;

  constructor(
    nodes: { id: string; url: string; weight?: number }[],
    config?: Partial<FailoverConfig>,
    options?: { validator?: ProviderValidator; telemetry?: (event: FailoverTelemetryEvent) => void },
  ) {
    this.config = {
      maxConsecutiveFailures: 3,
      cooldownPeriodMs: 60 * 1000, // 1 minute cooldown
      recoveryWeightBonus: 10,
      requestTimeoutMs: 5 * 1000,
      totalTimeoutMs: 15 * 1000,
      maxAttempts: 3,
      ...config,
    };
    this.validator = options?.validator;
    this.telemetrySink = options?.telemetry;

    this.nodes = nodes.map((n) => ({
      id: n.id,
      url: n.url,
      provider: new ethers.JsonRpcProvider(n.url),
      healthScore: 100,
      consecutiveFailures: 0,
      avgLatencyMs: 50, // Initial baseline
    }));
  }

  private emit(event: Omit<FailoverTelemetryEvent, 'timestamp'>): void {
    const sanitized: FailoverTelemetryEvent = {
      ...event,
      // Never leak URLs, credentials or raw provider payloads into telemetry.
      reason: event.reason ? this.sanitizeReason(event.reason) : undefined,
      timestamp: Date.now(),
    };
    if (this.telemetrySink) {
      try {
        this.telemetrySink(sanitized);
      } catch {
        // Telemetry must never break routing.
      }
    }
  }

  private sanitizeReason(reason: string): string {
    return reason
      .replace(/https?:\/\/[^\s"']+/gi, '[redacted-url]')
      .replace(/(api[_-]?key|token|secret|password)=([^&\s]+)/gi, '$1=[redacted]')
      .slice(0, 200);
  }

  private isNodeValid(node: ProviderNode): boolean {
    if (!this.validator) return true;
    try {
      const result = this.validator({ id: node.id, url: node.url });
      if (!result.valid) {
        this.emit({ type: 'rejected', nodeId: node.id, reason: result.reason ?? 'registry-validation-failed' });
      }
      return result.valid;
    } catch (err) {
      this.emit({ type: 'rejected', nodeId: node.id, reason: `validator-error: ${(err as Error).message}` });
      return false;
    }
  }

  /**
   * Returns the ordered list of candidate providers that are healthy, out of cooldown and
   * pass registry/preflight validation. Never returns unvalidated nodes.
   */
  public getCandidateProviders(): Array<{ id: string; provider: ethers.JsonRpcProvider }> {
    const now = Date.now();

    const availableNodes = this.nodes.filter((node) => {
      if (!this.isNodeValid(node)) return false;
      if (node.consecutiveFailures >= this.config.maxConsecutiveFailures) {
        if (node.lastFailureTime && now - node.lastFailureTime > this.config.cooldownPeriodMs) {
          // Cooldown expired, permit trial recovery
          node.consecutiveFailures = 0;
          node.healthScore = Math.min(100, node.healthScore + this.config.recoveryWeightBonus);
          console.info(`[PROVIDER_RECOVERY] Node ${node.id} exiting cooldown. Trial health score restored to ${node.healthScore}`);
          return true;
        }
        return false;
      }
      return true;
    });

    availableNodes.sort((a, b) => {
      if (b.healthScore !== a.healthScore) {
        return b.healthScore - a.healthScore;
      }
      return a.avgLatencyMs - b.avgLatencyMs;
    });

    return availableNodes.map((n) => ({ id: n.id, provider: n.provider }));
  }

  /**
   * Executes an RPC operation with bounded per-request and total timeouts, failing over across
   * validated providers only. Returns a structured result instead of throwing on provider errors.
   */
  public async executeWithFailover<T>(
    operation: (provider: ethers.JsonRpcProvider) => Promise<T>,
  ): Promise<FailoverAttemptResult<T>> {
    const startedAt = Date.now();
    const candidates = this.getCandidateProviders().slice(0, Math.max(1, this.config.maxAttempts));

    if (candidates.length === 0) {
      this.emit({ type: 'exhausted', reason: 'no-valid-providers' });
      return { ok: false, error: 'No validated RPC providers available', attempts: 0, elapsedMs: 0, timedOut: false };
    }

    let attempts = 0;
    let lastError = 'unknown-error';
    let timedOut = false;

    for (const candidate of candidates) {
      const remaining = this.config.totalTimeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        timedOut = true;
        lastError = 'total-timeout-exceeded';
        break;
      }

      const timeoutMs = Math.min(this.config.requestTimeoutMs, remaining);
      attempts++;
      this.emit({ type: 'selection', nodeId: candidate.id, attempts });

      const attemptStart = Date.now();
      try {
        const value = await this.withTimeout(operation(candidate.provider), timeoutMs);
        const latency = Date.now() - attemptStart;
        this.recordSuccess(candidate.id, latency);
        this.emit({ type: 'success', nodeId: candidate.id, attempts, elapsedMs: Date.now() - startedAt });
        return { ok: true, value, nodeId: candidate.id, attempts, elapsedMs: Date.now() - startedAt, timedOut: false };
      } catch (err) {
        const isTimeout = (err as Error)?.name === 'TimeoutError';
        timedOut = timedOut || isTimeout;
        lastError = isTimeout ? 'request-timeout' : (err as Error)?.message ?? 'provider-error';
        this.recordFailure(candidate.id, lastError);
        this.emit({ type: 'failure', nodeId: candidate.id, reason: lastError, attempts, elapsedMs: Date.now() - startedAt });
      }
    }

    this.emit({ type: 'exhausted', reason: lastError, attempts, elapsedMs: Date.now() - startedAt });
    return { ok: false, error: lastError, attempts, elapsedMs: Date.now() - startedAt, timedOut };
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`RPC request timed out after ${timeoutMs}ms`);
        err.name = 'TimeoutError';
        reject(err);
      }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }
=======

  /**
   * Retrieves the healthiest available provider node, bypassing nodes in cooldown. (#1317)
   */
  public getBestProvider(): { id: string; provider: ethers.JsonRpcProvider } {
    const candidates = this.getCandidateProviders();

    if (candidates.length === 0) {
      console.error('[PROVIDER_FAILOVER_FATAL] All RPC provider nodes are currently unhealthy, in cooldown or failed validation!');
      // Do not silently fall back to an unvalidated or unhealthy node.
      this.emit({ type: 'exhausted', reason: 'no-valid-providers' });
      throw new Error('No validated RPC provider available');
    }

    return candidates[0];
  }

  /**
   * Records a successful RPC request, improving health score and latency metrics. (#1317)
   */
  public recordSuccess(nodeId: string, latencyMs: number): void {
    const node = this.nodes.find((n) => n.id === nodeId);
    if (!node) return;

    node.consecutiveFailures = 0;
    node.avgLatencyMs = Math.round((node.avgLatencyMs * 4 + latencyMs) / 5); // Rolling average
    node.healthScore = Math.min(100, node.healthScore + 2);
  }

  /**
   * Records an RPC failure or timeout, penalizing health score and triggering failover logic. (#1317)
   */
  public recordFailure(nodeId: string, errorReason: string): void {
    const node = this.nodes.find((n) => n.id === nodeId);
    if (!node) return;

    node.consecutiveFailures++;
    node.healthScore = Math.max(0, node.healthScore - 25);
    node.lastFailureTime = Date.now();

    console.warn(`[PROVIDER_FAILURE] Node ${node.id} failed (consecutive: ${node.consecutiveFailures}, health: ${node.healthScore}). Reason: ${errorReason}`);

    if (node.consecutiveFailures >= this.config.maxConsecutiveFailures) {
      console.error(`[PROVIDER_FAILOVER] Node ${node.id} has exceeded max failures. Entering ${this.config.cooldownPeriodMs}ms cooldown.`);
    }
  }

  public getNodeStatus(): Array<{ id: string; healthScore: number; failures: number; avgLatencyMs: number; validated: boolean }> {
    return this.nodes.map((n) => ({
      id: n.id,
      healthScore: n.healthScore,
      failures: n.consecutiveFailures,
      avgLatencyMs: n.avgLatencyMs,
      validated: this.isNodeValid(n),
    }));
  }
}