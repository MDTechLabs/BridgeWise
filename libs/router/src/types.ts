/**
 * Types for the cross-chain liquidity and bridge path routing engine.
 *
 * @example
 * ```ts
 * import type { GraphNode, GraphEdge, PathResult, RoutingOptions } from '@bridgewise/router';
 * ```
 */

/**
 * A node in the bridge graph — a specific asset on a specific chain.
 */
export interface GraphNode {
  /** Unique identifier (e.g. "USDC:stellar", "ETH:ethereum"). */
  id: string;
  /** Chain name (e.g. "stellar", "ethereum", "polygon"). */
  chain: string;
  /** Asset symbol (e.g. "USDC", "ETH", "XLM"). */
  asset: string;
}

/**
 * A weighted edge in the bridge graph — a bridge route between two nodes.
 */
export interface GraphEdge {
  /** Source node ID. */
  sourceNode: string;
  /** Target node ID. */
  targetNode: string;
  /** Bridge protocol provider name (e.g. "layerzero", "hop", "stellar"). */
  provider: string;
  /** Estimated fee in input asset units. */
  fee: number;
  /** Estimated transfer time in milliseconds. */
  latencyMs: number;
  /** Available liquidity in input asset units. */
  liquidity: number;
  /** Whether the route is currently operational. */
  isActive: boolean;
}

/**
 * Result of a path-finding operation.
 */
export interface PathResult {
  /** The sequence of edges forming the path. */
  path: GraphEdge[];
  /** Total estimated fee across all hops. */
  totalFee: number;
  /** Total estimated time across all hops in milliseconds. */
  totalLatencyMs: number;
  /** Number of hops (edges) in the path. */
  totalHops: number;
  /** Unique bridge providers used in this path. */
  providers: string[];
  /** Composite score — lower is better (used for sorting). */
  score: number;
}

/**
 * Routing strategy selection.
 */
export type RoutingStrategy = "cheapest" | "fastest" | "balanced";

/**
 * Options for configuring a routing request.
 */
export interface RoutingOptions {
  /** Optimization strategy. */
  strategy: RoutingStrategy;
  /** Maximum acceptable slippage in basis points (default: 100 = 1%). */
  maxSlippageBps?: number;
  /** Bridge providers to prefer (will weight edges from these providers lower). */
  preferProviders?: string[];
  /** Bridge providers to exclude from routing. */
  excludeProviders?: string[];
  /** Maximum number of hops allowed (default: 5). */
  maxHops?: number;
}

/**
 * Structured breakdown of a route estimate.
 *
 * All monetary values are expressed in the input asset's smallest unit
 * (or the asset's native decimal units, consistently with the provider).
 */
export interface EstimateBreakdown {
  /** Principal amount being transferred (input asset units). */
  principal: number;
  /** Bridge/protocol fees charged by providers (input asset units). */
  bridgeFee: number;
  /** Estimated gas cost for the execution (input asset units). */
  gas: number;
  /** Slippage allowance in basis points applied to the quote. */
  slippageBps: number;
  /** Minimum amount the recipient is guaranteed to receive after fees and slippage. */
  minimumReceived: number;
}

/**
 * Metadata describing how a route was validated against the supported
 * chain/asset registry.
 */
export interface RegistryValidation {
  /** Whether the route passed registry validation. */
  valid: boolean;
  /** Registry version or identifier used for validation. */
  registryVersion?: string;
  /** Human-readable reasons when validation failed. */
  reasons?: string[];
}

/**
 * Identity and validity window for a quoted route.
 *
 * Provider responses are untrusted; consumers must check `isQuoteValid`
 * before using a quote for display or execution.
 */
export interface RouteIdentity {
  /** Stable identifier for this quoted route. */
  routeId: string;
  /** Epoch milliseconds when the quote was issued. */
  issuedAt: number;
  /** Epoch milliseconds when the quote expires. */
  expiresAt: number;
  /** Chain ID the quote was produced for. */
  chainId: number;
  /** Registry validation metadata for the route's chains/assets. */
  registryValidation?: RegistryValidation;
}

/**
 * A fully described, time-bounded route quote.
 */
export interface RouteQuote extends RouteIdentity {
  /** The sequence of edges forming the route. */
  path: GraphEdge[];
  /** Structured estimate breakdown. */
  estimate: EstimateBreakdown;
}

/**
 * Returns true when a quote's validity window is well-formed and still open
 * at `now` (defaults to the current time).
 */
export function isQuoteValid(
  quote: Pick<RouteIdentity, "issuedAt" | "expiresAt"> | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!quote) return false;
  const { issuedAt, expiresAt } = quote;
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt)) return false;
  if (expiresAt <= issuedAt) return false;
  return now >= issuedAt && now < expiresAt;
}

/**
 * Returns true when a quote has passed registry validation and its chain ID
 * matches the expected chain (when provided).
 */
export function isRegistryValid(
  quote: Pick<RouteIdentity, "chainId" | "registryValidation"> | null | undefined,
  expectedChainId?: number,
): boolean {
  if (!quote) return false;
  if (!Number.isInteger(quote.chainId) || quote.chainId <= 0) return false;
  if (expectedChainId !== undefined && quote.chainId !== expectedChainId) return false;
  return quote.registryValidation?.valid === true;
}

/**
 * Returns true when a quote is both within its validity window and registry-valid.
 */
export function isQuoteUsable(
  quote: (Pick<RouteIdentity, "issuedAt" | "expiresAt" | "chainId" | "registryValidation">) | null | undefined,
  now: number = Date.now(),
  expectedChainId?: number,
): boolean {
  return isQuoteValid(quote, now) && isRegistryValid(quote, expectedChainId);
}
