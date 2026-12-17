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

import { SUPPORTED_CHAIN_ASSETS } from "./cost-calculator";

/**
 * Supported chain/asset registry used to validate untrusted provider edges.
 * Keys are chain identifiers; values are the set of supported asset symbols.
 */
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
  if (typeof nodeId !== "string") return nodeId;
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
  if (typeof nodeId !== "string") return null;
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

export type SupportedRegistry = Record<string, readonly string[]>;

/**
 * Default supported networks for route discovery.
 */
export const DEFAULT_SUPPORTED_REGISTRY: SupportedRegistry = {
  ...SUPPORTED_CHAIN_ASSETS,
  stellar: ["USDC", "XLM", "EURC"],
  ethereum: [...SUPPORTED_CHAIN_ASSETS.ethereum, "ETH"],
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
  private readonly diagnostics: RejectionDiagnostic[] = [];
  private readonly registry: SupportedAssetRegistry;
  private assetRegistry?: AssetRegistry;
  private readonly rejectedHops: HopValidationIssue[] = [];
  private readonly hooks: PathFinderHooks;
  private readonly circuits: Map<string, ProviderCircuitState> = new Map();
  private readonly maxExpansions: number;

  constructor(options: SupportedAssetRegistry | AssetRegistry | {
    registry?: SupportedRegistry;
    assetRegistry?: AssetRegistry;
    hooks?: PathFinderHooks;
    maxExpansions?: number;
  } = {}) {
    if ("assetsByChain" in options) {
      this.registry = options;
      this.hooks = {};
      this.maxExpansions = DEFAULT_MAX_EXPANSIONS;
      return;
    }
    if ("chains" in options) options = { assetRegistry: options };
    this.assetRegistry = options.assetRegistry;
    const assetsByChain = new Map(
      Object.entries(options.registry ?? DEFAULT_SUPPORTED_REGISTRY).map(
        ([chain, assets]) => [normalizeChainId(chain), new Set(assets.map(normalizeAssetId))] as const,
      ),
    );
    this.registry = { chains: new Set(assetsByChain.keys()), assetsByChain };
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

  private checkNode(nodeId: string): ReturnType<typeof isSupportedNode> {
    if (!this.assetRegistry) return isSupportedNode(nodeId, this.registry);
    const node = parseNode(normalizeNodeId(nodeId, this.assetRegistry));
    if (!node) return { ok: false, reason: "malformed-edge" };
    const chain = this.assetRegistry.chains.find(entry => entry.chainId.toLowerCase() === node.chainId);
    return { ok: Boolean(chain?.assets.some(asset => asset.symbol.toUpperCase() === node.asset.toUpperCase())) };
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
    if (this.assetRegistry) {
      const rejected = validateHop(edge, this.assetRegistry);
      if (rejected.length) {
        this.rejectedHops.push(...rejected);
        return;
      }
      edge = {
        ...edge,
        sourceNode: normalizeNodeId(edge.sourceNode, this.assetRegistry),
        targetNode: normalizeNodeId(edge.targetNode, this.assetRegistry),
      };

    } else {
      for (const [endpoint, nodeId] of [["source", edge.sourceNode], ["destination", edge.targetNode]] as const) {
        const check = this.checkNode(nodeId);
        if (!check.ok) {
          this.recordRejection({
            reason: check.reason ?? (endpoint === "source" ? "unsupported-source-token" : "unsupported-destination-token"),
            edge,
            nodeId,
            detail: `The ${endpoint} node is not supported by the registry`,
          });
          return;
        }
      }
    }
    const key = edge.sourceNode;
    const existing = this.edges.get(key) ?? [];
    existing.push(edge);
    this.edges.set(key, existing);
  }

  /**
   * Add multiple edges at once.
   */
  setRegistry(registry: AssetRegistry): void {
    this.assetRegistry = registry;
    this.buildGraph([...this.edges.values()].flat());
  }

  getRejectedHops(): HopValidationIssue[] {
    return [...this.rejectedHops];
  }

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
    this.rejectedHops.length = 0;
    this.addEdges(edges);
  }

  /**
   * Get all routes originating from a node.
   */
  getRoutesFrom(nodeId: string): GraphEdge[] {
    const key = this.assetRegistry ? normalizeNodeId(nodeId, this.assetRegistry) : nodeId;
    return this.edges.get(key) ?? [];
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
    if (this.assetRegistry) {
      sourceNodeId = normalizeNodeId(sourceNodeId, this.assetRegistry);
      targetNodeId = normalizeNodeId(targetNodeId, this.assetRegistry);
    }
    const startedAt = Date.now();
    const now = startedAt;
    this.clearDiagnostics();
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

    // Validate the requested endpoints against the registry before routing.
    const sourceCheck = this.checkNode(sourceNodeId);
    if (!sourceCheck.ok) {
      this.recordRejection({
        reason: sourceCheck.reason ?? "unsupported-source-token",
        nodeId: sourceNodeId,
        detail: "Requested source node is not supported by the registry",
      });
      telemetry.outcome = "bounded_failure";
      telemetry.durationMs = Date.now() - startedAt;
      this.emitTelemetry(telemetry);
      return results;
    }
    const targetCheck = this.checkNode(targetNodeId);
    if (!targetCheck.ok) {
      this.recordRejection({
        reason: targetCheck.reason ?? "unsupported-destination-token",
        nodeId: targetNodeId,
        detail: "Requested destination node is not supported by the registry",
      });
      telemetry.outcome = "bounded_failure";
      telemetry.durationMs = Date.now() - startedAt;
      this.emitTelemetry(telemetry);
      return results;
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
        // Final guard: ensure every hop in the path is registry-valid.
        if (!this.isPathValid(path, targetNodeId)) {
          continue;
        }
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

        if (!isWellFormedEdge(edge)) {
          this.recordRejection({ reason: "malformed-edge", edge, detail: "Edge failed structural validation" });
          continue;
        }
        if (current.visited.has(edge.targetNode)) {
          reject("cycle");
          continue;
        }
        if (options.excludeProviders?.includes(edge.provider)) {
          reject("excluded_provider");
          this.recordRejection({ reason: "excluded-provider", edge, detail: "Provider excluded by routing options" });
          continue;
        }
        if (!edge.isActive) {
          reject("inactive");
          this.recordRejection({ reason: "inactive-edge", edge, detail: "Edge is inactive" });
          continue;
        }
        if (edge.liquidity <= 0) {
          reject("low_liquidity");
          this.recordRejection({ reason: "insufficient-liquidity", edge, detail: "Edge has no available liquidity" });
          continue;
        }
        if ((hops.get(current.nodeId) ?? 0) >= maxHops) {
          reject("max_hops");
          this.recordRejection({ reason: "max-hops-exceeded", edge, detail: "Maximum hop count exceeded" });
          continue;
        }

        if (!isEdgeWithinValidity(edge, now)) {
          reject("expired");
          continue;
        }
        if (!this.isProviderSelectable(edge.provider)) {
          reject("provider_unhealthy");
          continue;
        }

        // Validate the hop's source and target tokens against the registry.
        // Any unsupported intermediary token causes the hop to be dropped.
        const hopSourceCheck = this.checkNode(edge.sourceNode);
        if (!hopSourceCheck.ok) {
          reject("unsupported_asset");
          this.recordRejection({
            reason: hopSourceCheck.reason ?? "unsupported-source-token",
            edge,
            nodeId: edge.sourceNode,
            detail: "Hop source token is not supported by the registry",
          });
          continue;
        }
        const hopTargetCheck = this.checkNode(edge.targetNode);
        if (!hopTargetCheck.ok) {
          reject("unsupported_asset");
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
      const sourceCheck = this.checkNode(edge.sourceNode);
      if (!sourceCheck.ok) {
        this.recordRejection({
          reason: sourceCheck.reason ?? "unsupported-source-token",
          edge,
          nodeId: edge.sourceNode,
          detail: "Path contains an unsupported source token",
        });
        return false;
      }
      const targetCheck = this.checkNode(edge.targetNode);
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
