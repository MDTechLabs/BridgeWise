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
 * Reason codes describing why a candidate edge or path was rejected.
 */
export type RejectionReason =
  | "unsupported-intermediary-token"
  | "unsupported-source-token"
  | "unsupported-destination-token"
  | "unsupported-chain"
  | "malformed-edge"
  | "inactive-edge"
  | "insufficient-liquidity"
  | "excluded-provider"
  | "max-hops-exceeded";

/**
 * Diagnostic record for a rejected edge/path.
 */
export interface RejectionDiagnostic {
  reason: RejectionReason;
  edge?: GraphEdge;
  nodeId?: string;
  detail?: string;
}

/**
 * Registry describing which chains and assets are supported for routing.
 * Provider-supplied metadata is treated as untrusted and normalized before
 * being checked against this registry.
 */
export interface SupportedAssetRegistry {
  /** Supported chain identifiers (normalized, lower-case). */
  chains: ReadonlySet<string>;
  /** Supported asset identifiers keyed by normalized chain id. */
  assetsByChain: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Normalizes a chain identifier (trim + lower-case).
 */
export function normalizeChainId(chainId: string): string {
  return chainId.trim().toLowerCase();
}

/**
 * Normalizes an asset identifier (trim + lower-case). Handles both
 * `SYMBOL:chain` and `chain:SYMBOL` style identifiers by normalizing each
 * segment.
 */
export function normalizeAssetId(assetId: string): string {
  return assetId
    .split(":")
    .map((part) => part.trim().toLowerCase())
    .join(":");
}

/**
 * Splits a node id of the form `ASSET:chain` into its normalized parts.
 * Returns `null` when the node id is malformed.
 */
export function parseNodeId(nodeId: string): { asset: string; chain: string } | null {
  if (typeof nodeId !== "string") {
    return null;
  }
  const parts = nodeId.split(":");
  if (parts.length !== 2) {
    return null;
  }
  const asset = parts[0].trim().toLowerCase();
  const chain = parts[1].trim().toLowerCase();
  if (!asset || !chain) {
    return null;
  }
  return { asset, chain };
}

/**
 * Validates that a node id refers to a supported chain and asset.
 */
export function isSupportedNode(
  nodeId: string,
  registry: SupportedAssetRegistry,
): { ok: boolean; reason?: RejectionReason } {
  const parsed = parseNodeId(nodeId);
  if (!parsed) {
    return { ok: false, reason: "malformed-edge" };
  }
  if (!registry.chains.has(parsed.chain)) {
    return { ok: false, reason: "unsupported-chain" };
  }
  const assets = registry.assetsByChain.get(parsed.chain);
  if (!assets || !assets.has(parsed.asset)) {
    return { ok: false, reason: "unsupported-chain" };
  }
  return { ok: true };
}

/**
 * Validates that an edge is structurally well-formed. Provider data is
 * untrusted, so missing or invalid fields cause the edge to be skipped.
 */
export function isWellFormedEdge(edge: GraphEdge): boolean {
  if (!edge || typeof edge !== "object") {
    return false;
  }
  if (typeof edge.sourceNode !== "string" || typeof edge.targetNode !== "string") {
    return false;
  }
  if (typeof edge.provider !== "string" || edge.provider.trim() === "") {
    return false;
  }
  if (typeof edge.fee !== "number" || !Number.isFinite(edge.fee) || edge.fee < 0) {
    return false;
  }
  if (typeof edge.latencyMs !== "number" || !Number.isFinite(edge.latencyMs) || edge.latencyMs < 0) {
    return false;
  }
  if (typeof edge.liquidity !== "number" || !Number.isFinite(edge.liquidity)) {
    return false;
  }
  if (typeof edge.isActive !== "boolean") {
    return false;
  }
  return true;
}

/**
 * Default registry used when none is supplied. Accepts any well-formed
 * asset/chain pair so existing callers keep working, while still rejecting
 * malformed identifiers.
 */
function createPermissiveRegistry(): SupportedAssetRegistry {
  const chains = new Set<string>();
  const assetsByChain = new Map<string, Set<string>>();
  return {
    chains: {
      has: (chain: string) => {
        const normalized = normalizeChainId(chain);
        if (!normalized) {
          return false;
        }
        chains.add(normalized);
        return true;
      },
    } as unknown as ReadonlySet<string>,
    assetsByChain: {
      get: (chain: string) => {
        const normalized = normalizeChainId(chain);
        let assets = assetsByChain.get(normalized);
        if (!assets) {
          assets = new Set<string>();
          assetsByChain.set(normalized, assets);
        }
        return {
          has: (asset: string) => {
            const normalizedAsset = asset.trim().toLowerCase();
            if (!normalizedAsset) {
              return false;
            }
            assets!.add(normalizedAsset);
            return true;
          },
        } as unknown as ReadonlySet<string>;
      },
    } as unknown as ReadonlyMap<string, ReadonlySet<string>>,
  };
}
=======
import { GraphEdge, GraphNode, PathResult, RoutingOptions, RoutingStrategy } from "./types";

/**
 * Reason codes describing why a candidate edge or path was rejected.
 */
export type RejectionReason =
  | "unsupported-intermediary-token"
  | "unsupported-source-token"
  | "unsupported-destination-token"
  | "unsupported-chain"
  | "malformed-edge"
  | "inactive-edge"
  | "insufficient-liquidity"
  | "excluded-provider"
  | "max-hops-exceeded";

/**
 * Diagnostic record for a rejected edge/path.
 */
export interface RejectionDiagnostic {
  reason: RejectionReason;
  edge?: GraphEdge;
  nodeId?: string;
  detail?: string;
}

/**
 * Registry describing which chains and assets are supported for routing.
 * Provider-supplied metadata is treated as untrusted and normalized before
 * being checked against this registry.
 */
export interface SupportedAssetRegistry {
  /** Supported chain identifiers (normalized, lower-case). */
  chains: ReadonlySet<string>;
  /** Supported asset identifiers keyed by normalized chain id. */
  assetsByChain: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Normalizes a chain identifier (trim + lower-case).
 */
export function normalizeChainId(chainId: string): string {
  return chainId.trim().toLowerCase();
}

/**
 * Normalizes an asset identifier (trim + lower-case). Handles both
 * `SYMBOL:chain` and `chain:SYMBOL` style identifiers by normalizing each
 * segment.
 */
export function normalizeAssetId(assetId: string): string {
  return assetId
    .split(":")
    .map((part) => part.trim().toLowerCase())
    .join(":");
}

/**
 * Splits a node id of the form `ASSET:chain` into its normalized parts.
 * Returns `null` when the node id is malformed.
 */
export function parseNodeId(nodeId: string): { asset: string; chain: string } | null {
  if (typeof nodeId !== "string") {
    return null;
  }
  const parts = nodeId.split(":");
  if (parts.length !== 2) {
    return null;
  }
  const asset = parts[0].trim().toLowerCase();
  const chain = parts[1].trim().toLowerCase();
  if (!asset || !chain) {
    return null;
  }
  return { asset, chain };
}

/**
 * Validates that a node id refers to a supported chain and asset.
 */
export function isSupportedNode(
  nodeId: string,
  registry: SupportedAssetRegistry,
): { ok: boolean; reason?: RejectionReason } {
  const parsed = parseNodeId(nodeId);
  if (!parsed) {
    return { ok: false, reason: "malformed-edge" };
  }
  if (!registry.chains.has(parsed.chain)) {
    return { ok: false, reason: "unsupported-chain" };
  }
  const assets = registry.assetsByChain.get(parsed.chain);
  if (!assets || !assets.has(parsed.asset)) {
    return { ok: false, reason: "unsupported-chain" };
  }
  return { ok: true };
}

/**
 * Validates that an edge is structurally well-formed. Provider data is
 * untrusted, so missing or invalid fields cause the edge to be skipped.
 */
export function isWellFormedEdge(edge: GraphEdge): boolean {
  if (!edge || typeof edge !== "object") {
    return false;
  }
  if (typeof edge.sourceNode !== "string" || typeof edge.targetNode !== "string") {
    return false;
  }
  if (typeof edge.provider !== "string" || edge.provider.trim() === "") {
    return false;
  }
  if (typeof edge.fee !== "number" || !Number.isFinite(edge.fee) || edge.fee < 0) {
    return false;
  }
  if (typeof edge.latencyMs !== "number" || !Number.isFinite(edge.latencyMs) || edge.latencyMs < 0) {
    return false;
  }
  if (typeof edge.liquidity !== "number" || !Number.isFinite(edge.liquidity)) {
    return false;
  }
  if (typeof edge.isActive !== "boolean") {
    return false;
  }
  return true;
}

/**
 * Default registry used when none is supplied. Accepts any well-formed
 * asset/chain pair so existing callers keep working, while still rejecting
 * malformed identifiers.
 */
function createPermissiveRegistry(): SupportedAssetRegistry {
  const chains = new Set<string>();
  const assetsByChain = new Map<string, Set<string>>();
  return {
    chains: {
      has: (chain: string) => {
        const normalized = normalizeChainId(chain);
        if (!normalized) {
          return false;
        }
        chains.add(normalized);
        return true;
      },
    } as unknown as ReadonlySet<string>,
    assetsByChain: {
      get: (chain: string) => {
        const normalized = normalizeChainId(chain);
        let assets = assetsByChain.get(normalized);
        if (!assets) {
          assets = new Set<string>();
          assetsByChain.set(normalized, assets);
        }
        return {
          has: (asset: string) => {
            const normalizedAsset = asset.trim().toLowerCase();
            if (!normalizedAsset) {
              return false;
            }
            assets!.add(normalizedAsset);
            return true;
          },
        } as unknown as ReadonlySet<string>;
      },
    } as unknown as ReadonlyMap<string, ReadonlySet<string>>,
  };
}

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
  private readonly registry: SupportedAssetRegistry;
  private readonly diagnostics: RejectionDiagnostic[] = [];

  constructor(registry?: SupportedAssetRegistry) {
    this.registry = registry ?? createPermissiveRegistry();
  }

  /**
   * Returns the rejection diagnostics collected during the most recent
   * routing operation. Exposed for tests and telemetry.
   */
  getDiagnostics(): RejectionDiagnostic[] {
    return [...this.diagnostics];
  }

  /**
   * Clears collected diagnostics.
   */
  clearDiagnostics(): void {
    this.diagnostics.length = 0;
  }

  private recordRejection(diagnostic: RejectionDiagnostic): void {
    this.diagnostics.push(diagnostic);
  }

  /**
   * Add an edge to the routing graph. Malformed or unsupported edges are
   * rejected and recorded in diagnostics rather than crashing.
   */
  addEdge(edge: GraphEdge): void {
    if (!isWellFormedEdge(edge)) {
      this.recordRejection({ reason: "malformed-edge", edge, detail: "Edge failed structural validation" });
      return;
    }
    const sourceCheck = isSupportedNode(edge.sourceNode, this.registry);
    if (!sourceCheck.ok) {
      this.recordRejection({
        reason: sourceCheck.reason ?? "unsupported-source-token",
        edge,
        nodeId: edge.sourceNode,
        detail: "Source node is not supported by the registry",
      });
      return;
    }
    const targetCheck = isSupportedNode(edge.targetNode, this.registry);
    if (!targetCheck.ok) {
      this.recordRejection({
        reason: targetCheck.reason ?? "unsupported-destination-token",
        edge,
        nodeId: edge.targetNode,
        detail: "Destination node is not supported by the registry",
      });
      return;
    }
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
    this.clearDiagnostics();
    const results: PathResult[] = [];
    const maxHops = options.maxHops ?? 5;

    // Validate the requested endpoints against the registry before routing.
    const sourceCheck = isSupportedNode(sourceNodeId, this.registry);
    if (!sourceCheck.ok) {
      this.recordRejection({
        reason: sourceCheck.reason ?? "unsupported-source-token",
        nodeId: sourceNodeId,
        detail: "Requested source node is not supported by the registry",
      });
      return results;
    }
    const targetCheck = isSupportedNode(targetNodeId, this.registry);
    if (!targetCheck.ok) {
      this.recordRejection({
        reason: targetCheck.reason ?? "unsupported-destination-token",
        nodeId: targetNodeId,
        detail: "Requested destination node is not supported by the registry",
      });
      return results;
    }

    // Dijkstra's algorithm
    const distances: Map<string, number> = new Map();
    const previousEdges: Map<string, GraphEdge> = new Map();
    const unvisited: Set<string> = new Set();
    const hops: Map<string, number> = new Map();

    distances.set(sourceNodeId, 0);
    hops.set(sourceNodeId, 0);
    unvisited.add(sourceNodeId);

    const pq: DistantNode[] = [{ nodeId: sourceNodeId, distance: 0, path: [], visited: new Set() }];

    while (pq.length > 0) {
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
        // Final guard: ensure every hop in the path is registry-valid.
        if (!this.isPathValid(path, targetNodeId)) {
          continue;
        }
        const result = this.buildPathResult(path);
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
        if (!isWellFormedEdge(edge)) {
          this.recordRejection({ reason: "malformed-edge", edge, detail: "Edge failed structural validation" });
          continue;
        }
        if (current.visited.has(edge.targetNode)) {
          continue;
        }
        if (options.excludeProviders?.includes(edge.provider)) {
          this.recordRejection({ reason: "excluded-provider", edge, detail: "Provider excluded by routing options" });
          continue;
        }
        if (!edge.isActive) {
          this.recordRejection({ reason: "inactive-edge", edge, detail: "Edge is inactive" });
          continue;
        }
        if (edge.liquidity <= 0) {
          this.recordRejection({ reason: "insufficient-liquidity", edge, detail: "Edge has no available liquidity" });
          continue;
        }
        if ((hops.get(current.nodeId) ?? 0) >= maxHops) {
          this.recordRejection({ reason: "max-hops-exceeded", edge, detail: "Maximum hop count exceeded" });
          continue;
        }

        // Validate the hop's source and target tokens against the registry.
        // Any unsupported intermediary token causes the hop to be dropped.
        const hopSourceCheck = isSupportedNode(edge.sourceNode, this.registry);
        if (!hopSourceCheck.ok) {
          this.recordRejection({
            reason: hopSourceCheck.reason ?? "unsupported-source-token",
            edge,
            nodeId: edge.sourceNode,
            detail: "Hop source token is not supported by the registry",
          });
          continue;
        }
        const hopTargetCheck = isSupportedNode(edge.targetNode, this.registry);
        if (!hopTargetCheck.ok) {
          const isIntermediary = edge.targetNode !== targetNodeId;
          this.recordRejection({
            reason: isIntermediary
              ? "unsupported-intermediary-token"
              : (hopTargetCheck.reason ?? "unsupported-destination-token"),
            edge,
            nodeId: edge.targetNode,
            detail: isIntermediary
              ? "Hop intermediary token is not supported by the registry"
              : "Hop destination token is not supported by the registry",
          });
          continue;
        }

        const weight = edgeWeight(edge, options.strategy, options);
        const newDistance = current.distance + weight;

        if (!distances.has(edge.targetNode) || newDistance < distances.get(edge.targetNode)!) {
          distances.set(edge.targetNode, newDistance);
          previousEdges.set(edge.targetNode, edge);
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

    return results;
  }

  /**
   * Validates that every hop in a candidate path is well-formed and that all
   * source, intermediary and destination tokens are supported by the registry.
   */
  private isPathValid(path: GraphEdge[], targetNodeId: string): boolean {
    for (let i = 0; i < path.length; i++) {
      const edge = path[i];
      if (!isWellFormedEdge(edge)) {
        this.recordRejection({ reason: "malformed-edge", edge, detail: "Path contains a malformed edge" });
        return false;
      }
      const sourceCheck = isSupportedNode(edge.sourceNode, this.registry);
      if (!sourceCheck.ok) {
        this.recordRejection({
          reason: sourceCheck.reason ?? "unsupported-source-token",
          edge,
          nodeId: edge.sourceNode,
          detail: "Path contains an unsupported source token",
        });
        return false;
      }
      const targetCheck = isSupportedNode(edge.targetNode, this.registry);
      if (!targetCheck.ok) {
        const isIntermediary = edge.targetNode !== targetNodeId;
        this.recordRejection({
          reason: isIntermediary
            ? "unsupported-intermediary-token"
            : (targetCheck.reason ?? "unsupported-destination-token"),
          edge,
          nodeId: edge.targetNode,
          detail: isIntermediary
            ? "Path contains an unsupported intermediary token"
            : "Path contains an unsupported destination token",
        });
        return false;
      }
    }
    return true;
  }

  /**
   * Convert a path of edges into a PathResult.
   */
  private buildPathResult(path: GraphEdge[]): PathResult {
    const totalFee = path.reduce((sum, e) => sum + e.fee, 0);
    const totalLatencyMs = path.reduce((sum, e) => sum + e.latencyMs, 0);
    const providers = [...new Set(path.map((e) => e.provider))];

    return {
      path,
      totalFee,
      totalLatencyMs,
      totalHops: path.length,
      providers,
      score: totalFee + totalLatencyMs / 60000,
    };
  }
}
