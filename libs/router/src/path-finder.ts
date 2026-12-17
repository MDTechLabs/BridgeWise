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
 * Supported chain/asset registry entry. External provider data is untrusted and
 * must be validated against this registry before a hop can be used.
 */
export interface SupportedAsset {
  chainId: string;
  /** Canonical asset identifier (e.g. "USDC", "ETH"). */
  symbol: string;
  /** Native assets are the chain's gas token; wrapped-native are their ERC20/SEP-41 form. */
  kind: "native" | "wrapped-native" | "token";
  /** Canonical contract address for non-native assets. */
  address?: string;
  decimals: number;
  /** Optional canonical identifier of the wrapped form of a native asset. */
  wrappedSymbol?: string;
}

export interface SupportedChain {
  chainId: string;
  /** Native gas token symbol, e.g. "ETH", "XLM". */
  nativeSymbol: string;
  /** Wrapped form of the native token, e.g. "WETH". */
  wrappedNativeSymbol?: string;
  assets: SupportedAsset[];
}

export interface AssetRegistry {
  chains: SupportedChain[];
}

export interface HopValidationIssue {
  edgeId?: string;
  sourceNode: string;
  targetNode: string;
  reason: string;
}

export interface PathValidationMetadata {
  routeId: string;
  validFrom: number;
  validUntil: number;
  validatedAt: number;
  hops: Array<{
    edgeId: string;
    sourceNode: string;
    targetNode: string;
    sourceChainId: string;
    targetChainId: string;
    sourceAsset: string;
    targetAsset: string;
    provider: string;
    validUntil: number;
  }>;
}

const NATIVE_ALIASES = new Set(["native", "gas", "eth", "xlm", "sol", "matic", "bnb", "avax"]);
const WRAPPED_ALIASES = new Set(["wrapped", "weth", "wrapped-native", "wrappednative", "wxlm", "wsol"]);

/**
 * Normalizes a node identifier of the form `ASSET:chain` (or `ASSET:chain:address`).
 * Native and wrapped-native identifiers are canonicalized so that equivalent
 * representations (e.g. `native:ethereum`, `ETH:ethereum`, `WETH:ethereum`) resolve
 * to the same canonical asset symbol.
 */
export function normalizeNodeId(nodeId: string, registry?: AssetRegistry): string {
  const parts = nodeId.split(":");
  if (parts.length < 2) {
    return nodeId;
  }
  const rawAsset = parts[0].trim();
  const chainId = parts[1].trim().toLowerCase();
  const rest = parts.slice(2);

  let asset = rawAsset;
  const lower = rawAsset.toLowerCase();

  if (registry) {
    const chain = registry.chains.find((c) => c.chainId.toLowerCase() === chainId);
    if (chain) {
      if (NATIVE_ALIASES.has(lower) || lower === chain.nativeSymbol.toLowerCase()) {
        asset = chain.nativeSymbol;
      } else if (
        WRAPPED_ALIASES.has(lower) ||
        (chain.wrappedNativeSymbol && lower === chain.wrappedNativeSymbol.toLowerCase())
      ) {
        asset = chain.wrappedNativeSymbol ?? rawAsset;
      }
    }
  } else {
    if (NATIVE_ALIASES.has(lower)) {
      asset = "NATIVE";
    } else if (WRAPPED_ALIASES.has(lower)) {
      asset = "WRAPPED_NATIVE";
    }
  }

  return [asset, chainId, ...rest].join(":");
}

function parseNode(nodeId: string): { asset: string; chainId: string; address?: string } | null {
  const parts = nodeId.split(":");
  if (parts.length < 2) {
    return null;
  }
  const asset = parts[0].trim();
  const chainId = parts[1].trim().toLowerCase();
  const address = parts.length > 2 ? parts.slice(2).join(":") : undefined;
  if (!asset || !chainId) {
    return null;
  }
  return { asset, chainId, address };
}

/**
 * Validates a single hop against the supported chain/asset registry.
 * Returns a list of issues; an empty list means the hop is valid.
 */
export function validateHop(
  edge: GraphEdge,
  registry: AssetRegistry,
  now: number = Date.now(),
): HopValidationIssue[] {
  const issues: HopValidationIssue[] = [];
  const push = (reason: string) =>
    issues.push({ edgeId: edge.id, sourceNode: edge.sourceNode, targetNode: edge.targetNode, reason });

  if (!edge || typeof edge !== "object") {
    push("malformed edge");
    return issues;
  }
  if (typeof edge.provider !== "string" || edge.provider.trim().length === 0) {
    push("malformed provider");
  }
  if (typeof edge.fee !== "number" || !Number.isFinite(edge.fee) || edge.fee < 0) {
    push("invalid fee");
  }
  if (typeof edge.latencyMs !== "number" || !Number.isFinite(edge.latencyMs) || edge.latencyMs < 0) {
    push("invalid latency");
  }
  if (typeof edge.liquidity !== "number" || !Number.isFinite(edge.liquidity)) {
    push("invalid liquidity");
  }
  if (edge.validUntil !== undefined) {
    if (typeof edge.validUntil !== "number" || !Number.isFinite(edge.validUntil)) {
      push("invalid validity window");
    } else if (edge.validUntil <= now) {
      push("expired validity window");
    }
  }

  const source = parseNode(edge.sourceNode);
  const target = parseNode(edge.targetNode);
  if (!source || !target) {
    push("malformed node identifier");
    return issues;
  }

  const sourceChain = registry.chains.find((c) => c.chainId.toLowerCase() === source.chainId);
  const targetChain = registry.chains.find((c) => c.chainId.toLowerCase() === target.chainId);
  if (!sourceChain) {
    push(`unsupported source chain: ${source.chainId}`);
  }
  if (!targetChain) {
    push(`unsupported target chain: ${target.chainId}`);
  }
  if (!sourceChain || !targetChain) {
    return issues;
  }

  const findAsset = (chain: SupportedChain, asset: string, address?: string): SupportedAsset | undefined => {
    const lower = asset.toLowerCase();
    return chain.assets.find((a) => {
      if (address && a.address && a.address.toLowerCase() === address.toLowerCase()) {
        return true;
      }
      if (a.symbol.toLowerCase() === lower) {
        return true;
      }
      if (a.kind === "native" && NATIVE_ALIASES.has(lower)) {
        return true;
      }
      if (a.kind === "wrapped-native" && WRAPPED_ALIASES.has(lower)) {
        return true;
      }
      return false;
    });
  };

  const sourceAsset = findAsset(sourceChain, source.asset, source.address);
  const targetAsset = findAsset(targetChain, target.asset, target.address);
  if (!sourceAsset) {
    push(`unsupported source asset: ${source.asset} on ${source.chainId}`);
  }
  if (!targetAsset) {
    push(`unsupported target asset: ${target.asset} on ${target.chainId}`);
  }
  if (sourceAsset && (!Number.isInteger(sourceAsset.decimals) || sourceAsset.decimals < 0 || sourceAsset.decimals > 36)) {
    push(`invalid decimals for source asset: ${sourceAsset.symbol}`);
  }
  if (targetAsset && (!Number.isInteger(targetAsset.decimals) || targetAsset.decimals < 0 || targetAsset.decimals > 36)) {
    push(`invalid decimals for target asset: ${targetAsset.symbol}`);
  }

  return issues;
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
  private readonly rejected: HopValidationIssue[] = [];
  private registry?: AssetRegistry;

  constructor(registry?: AssetRegistry) {
    this.registry = registry;
  }

  /**
   * Set or replace the supported chain/asset registry used to validate hops.
   */
  setRegistry(registry: AssetRegistry): void {
    this.registry = registry;
  }

  /**
   * Returns the hops rejected during validation (for telemetry / diagnostics).
   */
  getRejectedHops(): HopValidationIssue[] {
    return [...this.rejected];
  }

  /**
   * Add an edge to the routing graph. When a registry is configured, the hop is
   * validated against it and rejected hops are never added (fail closed).
   */
  addEdge(edge: GraphEdge): void {
    if (this.registry) {
      const issues = validateHop(edge, this.registry);
      if (issues.length > 0) {
        this.rejected.push(...issues);
        return;
      }
    }
    const normalized: GraphEdge = {
      ...edge,
      sourceNode: this.registry ? normalizeNodeId(edge.sourceNode, this.registry) : edge.sourceNode,
      targetNode: this.registry ? normalizeNodeId(edge.targetNode, this.registry) : edge.targetNode,
    };
    const key = normalized.sourceNode;
    const existing = this.edges.get(key) ?? [];
    existing.push(normalized);
    this.edges.set(key, existing);
  }
=======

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
    const results: PathResult[] = [];
    const maxHops = options.maxHops ?? 5;
    const now = options.now ?? Date.now();
    const normalizedSource = this.registry ? normalizeNodeId(sourceNodeId, this.registry) : sourceNodeId;
    const normalizedTarget = this.registry ? normalizeNodeId(targetNodeId, this.registry) : targetNodeId;
    sourceNodeId = normalizedSource;
    targetNodeId = normalizedTarget;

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
        if (this.validatePath(path, now)) {
          const result = this.buildPathResult(path, now);
          results.push(result);
        }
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
        if (current.visited.has(edge.targetNode)) {
          continue;
        }
        if (options.excludeProviders?.includes(edge.provider)) {
          continue;
        }
        if (!edge.isActive) {
          continue;
        }
        if (edge.liquidity <= 0) {
          continue;
        }
        if ((hops.get(current.nodeId) ?? 0) >= maxHops) {
          continue;
        }
        if (this.registry) {
          const issues = validateHop(edge, this.registry, now);
          if (issues.length > 0) {
            this.rejected.push(...issues);
            continue;
          }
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
   * Re-validates every hop of a candidate path against the registry and the
   * current time. Returns false if any hop is invalid (fail closed).
   */
  private validatePath(path: GraphEdge[], now: number): boolean {
    if (path.length === 0) {
      return false;
    }
    if (!this.registry) {
      return true;
    }
    for (const edge of path) {
      const issues = validateHop(edge, this.registry, now);
      if (issues.length > 0) {
        this.rejected.push(...issues);
        return false;
      }
    }
    return true;
  }

  /**
   * Convert a path of edges into a PathResult, including route identity and
   * validity metadata.
   */
  private buildPathResult(path: GraphEdge[], now: number = Date.now()): PathResult {
    const totalFee = path.reduce((sum, e) => sum + e.fee, 0);
    const totalLatencyMs = path.reduce((sum, e) => sum + e.latencyMs, 0);
    const providers = [...new Set(path.map((e) => e.provider))];

    const validUntils = path
      .map((e) => e.validUntil)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    const validUntil = validUntils.length > 0 ? Math.min(...validUntils) : now + 60_000;
    const validFrom = now;

    const routeId = path
      .map((e) => `${e.id ?? `${e.sourceNode}->${e.targetNode}`}:${e.provider}`)
      .join("|");

    const hops = path.map((e) => {
      const source = parseNode(e.sourceNode);
      const target = parseNode(e.targetNode);
      return {
        edgeId: e.id ?? `${e.sourceNode}->${e.targetNode}`,
        sourceNode: e.sourceNode,
        targetNode: e.targetNode,
        sourceChainId: source?.chainId ?? "",
        targetChainId: target?.chainId ?? "",
        sourceAsset: source?.asset ?? "",
        targetAsset: target?.asset ?? "",
        provider: e.provider,
        validUntil: e.validUntil ?? validUntil,
      };
    });

    const validation: PathValidationMetadata = {
      routeId,
      validFrom,
      validUntil,
      validatedAt: now,
      hops,
    };

    return {
      path,
      totalFee,
      totalLatencyMs,
      totalHops: path.length,
      providers,
      score: totalFee + totalLatencyMs / 60000,
      routeId,
      validFrom,
      validUntil,
      validation,
    };
  }
}
