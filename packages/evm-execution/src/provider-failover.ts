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
  /** Maximum time a single RPC request may take before it is treated as a failure. */
  requestTimeoutMs: number;
  /** Maximum time allowed for a half-open recovery probe before it is aborted. */
  probeTimeoutMs: number;
}

export type ProviderValidator = (node: { id: string; url: string }) => { valid: boolean };

export type CircuitState = 'closed' | 'open' | 'half-open';

export interface FailoverDecisionTelemetry {
  timestamp: number;
  event: 'selected' | 'probe_started' | 'probe_succeeded' | 'probe_failed' | 'fail_closed' | 'cooldown_expired';
  nodeId?: string;
  circuitState?: CircuitState;
  candidateCount: number;
  availableCount: number;
  healthScore?: number;
  consecutiveFailures?: number;
  avgLatencyMs?: number;
  reason?: string;
}

export type TelemetrySink = (event: FailoverDecisionTelemetry) => void;

export class NoHealthyProviderError extends Error {
  public readonly code = 'NO_HEALTHY_PROVIDER';
  constructor(message = 'No RPC provider has passed a recovery probe; failing closed.') {
    super(message);
    this.name = 'NoHealthyProviderError';
  }
}

export class ProviderRequestTimeoutError extends Error {
  public readonly code = 'PROVIDER_REQUEST_TIMEOUT';
  constructor(nodeId: string, timeoutMs: number) {
    super(`RPC provider ${nodeId} timed out after ${timeoutMs}ms`);
    this.name = 'ProviderRequestTimeoutError';
  }
}

/**
 * Sanitizes arbitrary error reasons so telemetry never leaks URLs, credentials or
 * raw provider payloads. Only a bounded, alphanumeric summary is retained.
 */
export function sanitizeReason(reason: unknown): string {
  const raw = typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : String(reason ?? 'unknown');
  // Strip URLs, query strings and anything resembling a credential/token.
  const scrubbed = raw
    .replace(/https?:\/\/\S+/gi, '[redacted-url]')
    .replace(/(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/[^a-zA-Z0-9 _\-.:()\[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return scrubbed.slice(0, 160) || 'unknown';
}

export class EVMProviderFailoverManager {
  private nodes: ProviderNode[] = [];
  private readonly config: FailoverConfig;
  private readonly telemetrySink?: TelemetrySink;
  /** Nodes currently executing a half-open recovery probe. */
  private readonly probingNodes = new Set<string>();
  /** Nodes that have passed a probe and are eligible for selection again. */
  private readonly recoveredNodes = new Set<string>();

  constructor(
    nodes: { id: string; url: string; weight?: number }[],
    config?: Partial<FailoverConfig>,
    telemetrySink?: TelemetrySink,
    private readonly validator?: ProviderValidator,
  ) {
    this.config = {
      maxConsecutiveFailures: 3,
      cooldownPeriodMs: 60 * 1000, // 1 minute cooldown
      recoveryWeightBonus: 10,
      requestTimeoutMs: 10 * 1000,
      probeTimeoutMs: 5 * 1000,
      ...config,
    };

    this.telemetrySink = telemetrySink;

    this.nodes = nodes.map((n) => ({
      id: n.id,
      url: n.url,
      provider: new ethers.JsonRpcProvider(n.url),
      healthScore: 100,
      consecutiveFailures: 0,
      avgLatencyMs: 50, // Initial baseline
    }));
  }

  private emit(event: Omit<FailoverDecisionTelemetry, 'timestamp'>): void {
    const payload: FailoverDecisionTelemetry = { timestamp: Date.now(), ...event };
    if (this.telemetrySink) {
      try {
        this.telemetrySink(payload);
      } catch {
        // Telemetry must never break routing decisions.
      }
    }
  }

  private getCircuitState(node: ProviderNode): CircuitState {
    if (node.consecutiveFailures < this.config.maxConsecutiveFailures) {
      return 'closed';
    }
    if (this.probingNodes.has(node.id) ||
        (node.lastFailureTime !== undefined && Date.now() - node.lastFailureTime >= this.config.cooldownPeriodMs)) {
      return 'half-open';
    }
    return 'open';
  }

  /**
   * Retrieves the healthiest available provider node, bypassing nodes in cooldown. (#1317)
   * Nodes whose cooldown has expired enter a half-open state and must pass a bounded
   * recovery probe before they can be selected again. If no node is eligible the manager
   * fails closed by throwing {@link NoHealthyProviderError} rather than selecting an
   * unprobed node.
   */
  public getBestProvider(): { id: string; provider: ethers.JsonRpcProvider } {
    const now = Date.now();
    const candidateCount = this.nodes.length;

    const availableNodes = this.nodes.filter((node) => {
      if (!this.isNodeValid(node)) return false;
      if (node.consecutiveFailures >= this.config.maxConsecutiveFailures) {
        if (this.recoveredNodes.has(node.id)) {
          return true;
        }
        if (node.lastFailureTime && now - node.lastFailureTime > this.config.cooldownPeriodMs) {
          // Cooldown expired: node is eligible only for a half-open probe, not direct selection.
          this.emit({
            event: 'cooldown_expired',
            nodeId: node.id,
            circuitState: 'half-open',
            candidateCount,
            availableCount: 0,
            healthScore: node.healthScore,
            consecutiveFailures: node.consecutiveFailures,
            avgLatencyMs: node.avgLatencyMs,
          });
          return false;
        }
        return false;
      }
      return true;
    });

    if (availableNodes.length === 0) {
      this.emit({
        event: 'fail_closed',
        candidateCount,
        availableCount: 0,
        reason: 'no_healthy_provider',
      });
      throw new NoHealthyProviderError();
    }

    // Sort by highest health score, then lowest latency
    availableNodes.sort((a, b) => {
      if (b.healthScore !== a.healthScore) {
        return b.healthScore - a.healthScore;
      }
      return a.avgLatencyMs - b.avgLatencyMs;
    });

    const selected = availableNodes[0];
    this.emit({
      event: 'selected',
      nodeId: selected.id,
      circuitState: this.getCircuitState(selected),
      candidateCount,
      availableCount: availableNodes.length,
      healthScore: selected.healthScore,
      consecutiveFailures: selected.consecutiveFailures,
      avgLatencyMs: selected.avgLatencyMs,
    });

    return { id: selected.id, provider: selected.provider };
  }

  /**
   * Runs a bounded half-open recovery probe against a node whose cooldown has expired.
   * Returns true only when the probe succeeds within {@link FailoverConfig.probeTimeoutMs}.
   * A failed or timed-out probe re-opens the circuit and restarts the cooldown.
   */
  public async probeNode(nodeId: string): Promise<boolean> {
    const node = this.nodes.find((n) => n.id === nodeId);
    if (!node || !this.isNodeValid(node)) return false;

    if (node.consecutiveFailures < this.config.maxConsecutiveFailures) {
      return true;
    }
    if (this.getCircuitState(node) !== "half-open" || this.probingNodes.has(nodeId)) {
      return false;
    }

    this.probingNodes.add(nodeId);
    this.emit({
      event: 'probe_started',
      nodeId,
      circuitState: 'half-open',
      candidateCount: this.nodes.length,
      availableCount: 0,
      healthScore: node.healthScore,
      consecutiveFailures: node.consecutiveFailures,
      avgLatencyMs: node.avgLatencyMs,
    });

    const startedAt = Date.now();
    try {
      await this.withTimeout(node.provider.getBlockNumber(), this.config.probeTimeoutMs, nodeId);
      const latency = Date.now() - startedAt;

      this.probingNodes.delete(nodeId);
      this.recoveredNodes.add(nodeId);
      node.consecutiveFailures = 0;
      node.avgLatencyMs = Math.round((node.avgLatencyMs * 4 + latency) / 5);
      node.healthScore = Math.min(100, node.healthScore + this.config.recoveryWeightBonus);

      this.emit({
        event: 'probe_succeeded',
        nodeId,
        circuitState: 'closed',
        candidateCount: this.nodes.length,
        availableCount: 1,
        healthScore: node.healthScore,
        consecutiveFailures: node.consecutiveFailures,
        avgLatencyMs: node.avgLatencyMs,
      });
      return true;
    } catch (err) {
      this.probingNodes.delete(nodeId);
      this.recoveredNodes.delete(nodeId);
      node.consecutiveFailures = this.config.maxConsecutiveFailures;
      node.healthScore = Math.max(0, node.healthScore - 25);
      node.lastFailureTime = Date.now();

      this.emit({
        event: 'probe_failed',
        nodeId,
        circuitState: 'open',
        candidateCount: this.nodes.length,
        availableCount: 0,
        healthScore: node.healthScore,
        consecutiveFailures: node.consecutiveFailures,
        avgLatencyMs: node.avgLatencyMs,
        reason: sanitizeReason(err),
      });
      return false;
    }
  }

  /**
   * Executes an RPC call against the best available provider with a bounded timeout.
   * Timeouts are recorded as failures and surfaced to the caller; no unprobed fallback
   * node is ever selected.
   */
  public async executeWithFailover<T>(
    operation: (provider: ethers.JsonRpcProvider) => Promise<T>,
  ): Promise<{ nodeId: string; result: T }> {
    const { id, provider } = this.getBestProvider();
    const startedAt = Date.now();
    try {
      const result = await this.withTimeout(operation(provider), this.config.requestTimeoutMs, id);
      this.recordSuccess(id, Date.now() - startedAt);
      return { nodeId: id, result };
    } catch (err) {
      this.recordFailure(id, sanitizeReason(err));
      throw err;
    }
  }

  private isNodeValid(node: ProviderNode): boolean {
    try {
      return this.validator?.({ id: node.id, url: node.url }).valid ?? true;
    } catch {
      return false;
    }
  }

  /** Tries bounded fallback for read-only RPC operations. */
  public async executeReadWithFallback<T>(
    operation: (provider: ethers.JsonRpcProvider) => Promise<T>,
    budget: { totalTimeoutMs: number; maxAttempts: number },
  ): Promise<{ nodeId: string; result: T }> {
    if (!Number.isFinite(budget.totalTimeoutMs) || budget.totalTimeoutMs <= 0 ||
        !Number.isSafeInteger(budget.maxAttempts) || budget.maxAttempts < 1) {
      throw new Error('Invalid provider fallback budget');
    }

    const deadline = Date.now() + Math.min(budget.totalTimeoutMs, 60_000);
    const candidates = this.nodes
      .filter(node => this.getCircuitState(node) === 'closed' && this.isNodeValid(node))
      .sort((a, b) => b.healthScore - a.healthScore || a.avgLatencyMs - b.avgLatencyMs)
      .slice(0, budget.maxAttempts);
    for (const node of candidates) {
      const startedAt = Date.now();
      const remaining = deadline - startedAt;
      if (remaining <= 0) break;
      if (this.getCircuitState(node) !== 'closed' || !this.isNodeValid(node)) continue;
      try {
        const result = await this.withTimeout(
          operation(node.provider),
          Math.min(this.config.requestTimeoutMs, remaining),
          node.id,
        );
        this.recordSuccess(node.id, Date.now() - startedAt);
        return { nodeId: node.id, result };
      } catch (error) {
        this.recordFailure(node.id, sanitizeReason(error));
      }
    }
    throw new NoHealthyProviderError('No validated RPC provider completed the request within the fallback budget.');
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, nodeId: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderRequestTimeoutError(nodeId, timeoutMs)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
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
    this.recoveredNodes.delete(nodeId);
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
    this.recoveredNodes.delete(nodeId);

    const safeReason = sanitizeReason(errorReason);
    console.warn(`[PROVIDER_FAILURE] Node ${node.id} failed (consecutive: ${node.consecutiveFailures}, health: ${node.healthScore}). Reason: ${safeReason}`);

    if (node.consecutiveFailures >= this.config.maxConsecutiveFailures) {
      console.error(`[PROVIDER_FAILOVER] Node ${node.id} has exceeded max failures. Entering ${this.config.cooldownPeriodMs}ms cooldown.`);
    }

    this.emit({
      event: 'probe_failed',
      nodeId: node.id,
      circuitState: this.getCircuitState(node),
      candidateCount: this.nodes.length,
      availableCount: 0,
      healthScore: node.healthScore,
      consecutiveFailures: node.consecutiveFailures,
      avgLatencyMs: node.avgLatencyMs,
      reason: safeReason,
    });
  }

  public getNodeStatus(): Array<{ id: string; healthScore: number; failures: number; avgLatencyMs: number; circuitState: CircuitState }> {
    return this.nodes.map((n) => ({
      id: n.id,
      healthScore: n.healthScore,
      failures: n.consecutiveFailures,
      avgLatencyMs: n.avgLatencyMs,
      circuitState: this.getCircuitState(n),
    }));
  }
}
