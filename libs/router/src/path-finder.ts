/**
 * Path finder for cross-chain bridge routing.
 *
 * Builds a graph of bridge routes as weighted edges and uses Dijkstra's
 * algorithm to find optimal transfer paths based on the selected strategy
 * (cheapest, fastest, or balanced).
 *
 * @example
 * ```ts
 * const finder = new PathFinder();
 * finder.addEdge(edge1);
 * finder.addEdge(edge2);
 * const result = finder.findPath("USDC:stellar", "USDC:ethereum", { strategy: "cheapest" });
 * ```
 */

import { GraphEdge, GraphNode, PathResult, RoutingOptions, RoutingStrategy } from "./types";

/**
 * Supported chain/asset registry used to validate untrusted provider edges.
 * Keys are chain identifiers; values are the set of supported asset symbols.
 */
export type SupportedRegistry = Record<string, readonly string[]>;

/**
 * Default registry used when the caller does not supply one. It is intentionally
 * permissive for chains/assets that are not explicitly enumerated, but any
 * entry present here is enforced.
 */
export const DEFAULT_SUPPORTED_REGISTRY: SupportedRegistry = {
  stellar: ["USDC", "XLM", "EURC"],
  ethereum: ["USDC", "USDT", "DAI", "WETH", "ETH"],
  polygon: ["USDC", "USDT", "DAI", "WETH"],
  solana: ["USDC", "USDT", "SOL"],
  arbitrum: ["USDC", "USDT", "DAI", "WETH"],
  optimism: ["USDC", "USDT", "DAI", "WETH"],
};

/**
 * Circuit-breaker state for a route provider. A provider that has tripped the
 * breaker must pass a recovery probe before its edges may be selected again.
 */
export interface ProviderCircuitState {
  /** Whether the breaker is currently open (provider is considered unhealthy). */
  open: boolean;
  /** Timestamp (ms) of the last successful recovery probe, if any. */
  lastProbeAt?: number;
  /** Timestamp (ms) when the breaker was opened. */
  openedAt?: number;
  /** Number of consecutive failures observed. */
  failures: number;
}

/**
 * Sanitized telemetry record for a route decision. Never contains secrets,
 * credentials, or raw provider payloads.
 */
export interface RouteDecisionTelemetry {
  sourceNodeId: string;
  targetNodeId: string;
  strategy: RoutingStrategy;
  maxHops: number;
  excludedProviders: string[];
  preferredProviders: string[];
  consideredEdges: number;
  rejectedEdges: number;
  rejectionReasons: Record<string, number>;
  selectedProviders: string[];
  selectedHops: number;
  outcome: "found" | "not_found" | "bounded_failure";
  durationMs: number;
}

/**
 * Optional hooks for telemetry and provider health. All are best-effort and
 * must never throw into the routing path.
 */
export interface PathFinderHooks {
  onTelemetry?: (record: RouteDecisionTelemetry) => void;
  /** Returns true when the provider is healthy enough to be selected. */
  isProviderHealthy?: (provider: string) => boolean;
}

/** Maximum number of edges expanded before the search is bounded off. */
const DEFAULT_MAX_EXPANSIONS = 10_000;
/** Default validity window for a discovered route (ms). */
const DEFAULT_ROUTE_VALIDITY_MS = 30_000;

/**
 * Parse a node id of the form "ASSET:chain" into its parts. Returns null when
 * the id is malformed.
 */
function parseNodeId(nodeId: string): { asset: string; chain: string } | null {
  if (typeof nodeId !== "string") return null;
  const idx = nodeId.indexOf(":");
  if (idx <= 0 || idx === nodeId.length - 1) return null;
  const asset = nodeId.slice(0, idx).trim();
  const chain = nodeId.slice(idx + 1).trim();
  if (!asset || !chain) return null;
  return { asset, chain };
}

/**
 * Validate an edge against the supported chain/asset registry. Returns a
 * rejection reason string when invalid, or null when valid.
 */
function validateEdgeAgainstRegistry(edge: GraphEdge, registry: SupportedRegistry): string | null {
  if (!edge || typeof edge !== "object") return "malformed_edge";
  if (typeof edge.sourceNode !== "string" || typeof edge.targetNode !== "string") return "malformed_edge";
  if (typeof edge.provider !== "string" || edge.provider.length === 0) return "malformed_edge";
  if (typeof edge.fee !== "number" || !Number.isFinite(edge.fee) || edge.fee < 0) return "malformed_edge";
  if (typeof edge.latencyMs !== "number" || !Number.isFinite(edge.latencyMs) || edge.latencyMs < 0) {
    return "malformed_edge";
  }
  if (typeof edge.liquidity !== "number" || !Number.isFinite(edge.liquidity)) return "malformed_edge";

  const source = parseNodeId(edge.sourceNode);
  const target = parseNodeId(edge.targetNode);
  if (!source || !target) return "malformed_node_id";

  for (const part of [source, target]) {
    const supportedAssets = registry[part.chain];
    if (supportedAssets && !supportedAssets.includes(part.asset)) {
      return "unsupported_asset";
    }
  }
  return null;
}

/**
 * Determine whether an edge is within its validity window. Edges without an
 * explicit validity window are treated as valid only when they carry a
 * non-expired `expiresAt` if present.
 */
function isEdgeWithinValidity(edge: GraphEdge, now: number): boolean {
  const anyEdge = edge as GraphEdge & { expiresAt?: number; validUntil?: number };
  const expiresAt = anyEdge.expiresAt ?? anyEdge.validUntil;
  if (typeof expiresAt === "number") {
    if (!Number.isFinite(expiresAt)) return false;
    if (expiresAt <= now) return false;
  }
  return true;
}
=======

/**
 * Priority queue entry for Dijkstra's algorithm.
 */
interface DistantNode {
  nodeId: string;
  distance: number;
  path: GraphEdge[];
  visited: Set<string>;
}

/**
 * Computes the edge weight based on the routing strategy.
 */
function edgeWeight(edge: GraphEdge, strategy: RoutingStrategy, options: RoutingOptions): number {
  switch (strategy) {
    case "cheapest":
      return edge.fee + (options.preferProviders?.includes(edge.provider) ? edge.fee * -0.1 : 0);
    case "fastest":
      return edge.latencyMs + (options.preferProviders?.includes(edge.provider) ? edge.latencyMs * -0.1 : 0);
    case "balanced": {
      const maxFee = 1;
      const maxLatency = 60000;
      const normalizedFee = Math.min(edge.fee / maxFee, 1);
      const normalizedLatency = Math.min(edge.latencyMs / maxLatency, 1);
      const weight = normalizedFee * 0.5 + normalizedLatency * 0.5;
      return weight + (options.preferProviders?.includes(edge.provider) ? weight * -0.1 : 0);
    }
  }
}

/**
 * Finds optimal cross-chain transfer paths using Dijkstra's algorithm.
 */
export class PathFinder {
  private readonly edges: Map<string, GraphEdge[]> = new Map();
  private readonly registry: SupportedRegistry;
  private readonly hooks: PathFinderHooks;
  private readonly circuits: Map<string, ProviderCircuitState> = new Map();
  private readonly maxExpansions: number;

  constructor(options: {
    registry?: SupportedRegistry;
    hooks?: PathFinderHooks;
    maxExpansions?: number;
  } = {}) {
    this.registry = options.registry ?? DEFAULT_SUPPORTED_REGISTRY;
    this.hooks = options.hooks ?? {};
    this.maxExpansions = options.maxExpansions ?? DEFAULT_MAX_EXPANSIONS;
  }

  /**
   * Record a provider failure. After `threshold` consecutive failures the
   * circuit breaker opens and the provider's edges are excluded until a
   * recovery probe succeeds.
   */
  recordProviderFailure(provider: string, threshold: number = 3): void {
    const state = this.circuits.get(provider) ?? { open: false, failures: 0 };
    state.failures += 1;
    if (state.failures >= threshold) {
      state.open = true;
      state.openedAt = Date.now();
    }
    this.circuits.set(provider, state);
  }

  /**
   * Record a successful recovery probe for a provider, closing its breaker.
   */
  recordRecoveryProbe(provider: string, success: boolean): void {
    const state = this.circuits.get(provider) ?? { open: false, failures: 0 };
    if (success) {
      state.open = false;
      state.failures = 0;
      state.lastProbeAt = Date.now();
    } else {
      state.open = true;
      state.openedAt = Date.now();
    }
    this.circuits.set(provider, state);
  }

  /**
   * Returns true when a provider may be selected. A provider with an open
   * breaker is never selectable until a recovery probe has passed.
   */
  isProviderSelectable(provider: string): boolean {
    const state = this.circuits.get(provider);
    if (state?.open) return false;
    if (this.hooks.isProviderHealthy) {
      try {
        return this.hooks.isProviderHealthy(provider) === true;
      } catch {
        return false;
      }
    }
    return true;
  }
=======

  /**
   * Add an edge to the routing graph.
   */
  addEdge(edge: GraphEdge): void {
    const key = edge.sourceNode;
    const existing = this.edges.get(key) ?? [];
    existing.push(edge);
    this.edges.set(key, existing);
  }

  /**
   * Add multiple edges at once.
   */
  addEdges(edges: GraphEdge[]): void {
    for (const edge of edges) {
      this.addEdge(edge);
    }
  }

  /**
   * Build the graph from a list of edges (replaces all existing edges).
   */
  buildGraph(edges: GraphEdge[]): void {
    this.edges.clear();
    this.addEdges(edges);
  }

  /**
   * Get all routes originating from a node.
   */
  getRoutesFrom(nodeId: string): GraphEdge[] {
    return this.edges.get(nodeId) ?? [];
  }

  /**
   * Find the optimal path between two nodes using Dijkstra's algorithm.
   *
   * Returns the best path according to the selected strategy, or `null` if
   * no path exists within the given constraints.
   */
  findPath(
    sourceNodeId: string,
    targetNodeId: string,
    options: RoutingOptions = { strategy: "cheapest" },
  ): PathResult | null {
    const results = this.findPaths(sourceNodeId, targetNodeId, options, 1);
    return results.length > 0 ? results[0] : null;
  }

  /**
   * Find multiple paths between two nodes, ordered by score.
   */
  findPaths(
    sourceNodeId: string,
    targetNodeId: string,
    options: RoutingOptions = { strategy: "cheapest" },
    maxResults: number = 5,
  ): PathResult[] {
    const startedAt = Date.now();
    const now = startedAt;
    const results: PathResult[] = [];
    const maxHops = options.maxHops ?? 5;

    const telemetry: RouteDecisionTelemetry = {
      sourceNodeId,
      targetNodeId,
      strategy: options.strategy,
      maxHops,
      excludedProviders: [...(options.excludeProviders ?? [])],
      preferredProviders: [...(options.preferProviders ?? [])],
      consideredEdges: 0,
      rejectedEdges: 0,
      rejectionReasons: {},
      selectedProviders: [],
      selectedHops: 0,
      outcome: "not_found",
      durationMs: 0,
    };

    const reject = (reason: string): void => {
      telemetry.rejectedEdges += 1;
      telemetry.rejectionReasons[reason] = (telemetry.rejectionReasons[reason] ?? 0) + 1;
    };

    // Validate endpoints against the supported registry before searching.
    const sourceParts = parseNodeId(sourceNodeId);
    const targetParts = parseNodeId(targetNodeId);
    if (!sourceParts || !targetParts) {
      telemetry.outcome = "bounded_failure";
      telemetry.durationMs = Date.now() - startedAt;
      this.emitTelemetry(telemetry);
      return results;
    }
    for (const part of [sourceParts, targetParts]) {
      const supportedAssets = this.registry[part.chain];
      if (supportedAssets && !supportedAssets.includes(part.asset)) {
        telemetry.outcome = "bounded_failure";
        telemetry.durationMs = Date.now() - startedAt;
        this.emitTelemetry(telemetry);
        return results;
      }
    }

    // Dijkstra's algorithm
    const distances: Map<string, number> = new Map();
    const hops: Map<string, number> = new Map();

    distances.set(sourceNodeId, 0);
    hops.set(sourceNodeId, 0);

    const pq: DistantNode[] = [{ nodeId: sourceNodeId, distance: 0, path: [], visited: new Set() }];
    let expansions = 0;

    while (pq.length > 0) {
      if (expansions >= this.maxExpansions) {
        telemetry.outcome = "bounded_failure";
        break;
      }
      expansions += 1;

      // Extract min (simple linear scan — swap for binary heap for large graphs)
      let minIdx = 0;
      for (let i = 1; i < pq.length; i++) {
        if (pq[i].distance < pq[minIdx].distance) {
          minIdx = i;
        }
      }
      const current = pq.splice(minIdx, 1)[0];

      if (current.nodeId === targetNodeId) {
        const path = current.path;
        const result = this.buildPathResult(path, now);
        results.push(result);
        if (results.length >= maxResults) {
          break;
        }
        continue;
      }

      if (current.visited.has(current.nodeId)) {
        continue;
      }
      current.visited.add(current.nodeId);

      const neighbors = this.edges.get(current.nodeId) ?? [];

      for (const edge of neighbors) {
        telemetry.consideredEdges += 1;

        if (current.visited.has(edge.targetNode)) {
          reject("cycle");
          continue;
        }
        if (options.excludeProviders?.includes(edge.provider)) {
          reject("excluded_provider");
          continue;
        }
        if (!edge.isActive) {
          reject("inactive");
          continue;
        }
        if (edge.liquidity <= 0) {
          reject("low_liquidity");
          continue;
        }
        if ((hops.get(current.nodeId) ?? 0) >= maxHops) {
          reject("max_hops");
          continue;
        }
        if (!isEdgeWithinValidity(edge, now)) {
          reject("expired");
          continue;
        }
        const registryError = validateEdgeAgainstRegistry(edge, this.registry);
        if (registryError) {
          reject(registryError);
          continue;
        }
        if (!this.isProviderSelectable(edge.provider)) {
          reject("provider_unhealthy");
          continue;
        }

        const weight = edgeWeight(edge, options.strategy, options);
        if (!Number.isFinite(weight) || weight < 0) {
          reject("malformed_weight");
          continue;
        }
        const newDistance = current.distance + weight;

        if (!distances.has(edge.targetNode) || newDistance < distances.get(edge.targetNode)!) {
          distances.set(edge.targetNode, newDistance);
          hops.set(edge.targetNode, (hops.get(current.nodeId) ?? 0) + 1);
          pq.push({
            nodeId: edge.targetNode,
            distance: newDistance,
            path: [...current.path, edge],
            visited: new Set(current.visited),
          });
        }
      }
    }

    if (results.length > 0) {
      telemetry.outcome = "found";
      telemetry.selectedProviders = results[0].providers;
      telemetry.selectedHops = results[0].totalHops;
    }
    telemetry.durationMs = Date.now() - startedAt;
    this.emitTelemetry(telemetry);

    return results;
  }

  /**
   * Emit sanitized telemetry without letting hook failures affect routing.
   */
  private emitTelemetry(record: RouteDecisionTelemetry): void {
    if (!this.hooks.onTelemetry) return;
    try {
      this.hooks.onTelemetry(record);
    } catch {
      // Telemetry must never break routing.
    }
  }

  /**
   * Convert a path of edges into a PathResult, attaching route identity and a
   * bounded validity window.
   */
  private buildPathResult(path: GraphEdge[], now: number = Date.now()): PathResult {
    const totalFee = path.reduce((sum, e) => sum + e.fee, 0);
    const totalLatencyMs = path.reduce((sum, e) => sum + e.latencyMs, 0);
    const providers = [...new Set(path.map((e) => e.provider))];

    // Route identity is derived from the ordered provider/edge sequence so it
    // is stable for identical routes and distinct across alternatives.
    const routeId = path
      .map((e) => `${e.provider}:${e.sourceNode}->${e.targetNode}`)
      .join("|");

    // Validity window is bounded by the earliest edge expiry, if any, and
    // capped at the default window.
    let validUntil = now + DEFAULT_ROUTE_VALIDITY_MS;
    for (const edge of path) {
      const anyEdge = edge as GraphEdge & { expiresAt?: number; validUntil?: number };
      const expiresAt = anyEdge.expiresAt ?? anyEdge.validUntil;
      if (typeof expiresAt === "number" && Number.isFinite(expiresAt)) {
        validUntil = Math.min(validUntil, expiresAt);
      }
    }

    return {
      path,
      totalFee,
      totalLatencyMs,
      totalHops: path.length,
      providers,
      score: totalFee + totalLatencyMs / 60000,
      routeId,
      validFrom: now,
      validUntil,
    } as PathResult;
  }
}
