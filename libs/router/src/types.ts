/**
 * Types for the cross-chain liquidity and bridge path routing engine.
 *
 * @example
 * ```ts
 * import type { GraphNode, GraphEdge, PathResult, RoutingOptions } from '@bridgewise/router';
 * ```
 */

/**
 * Classification of an asset identifier.
 *
 * - `native`: the chain's native gas token (e.g. ETH on Ethereum, XLM on Stellar).
 * - `wrapped-native`: the canonical wrapped form of the native token (e.g. WETH, WXLM).
 * - `erc20`: any other fungible token contract.
 */
export type AssetKind = "native" | "wrapped-native" | "erc20";

/**
 * Canonical, chain-scoped asset identifier.
 *
 * `address` is the lower-cased contract address for `wrapped-native` and `erc20`
 * assets, and the canonical native sentinel (`NATIVE_SENTINEL`) for `native` assets.
 */
export interface CanonicalAssetId {
  /** Numeric chain identifier (EIP-155 chain ID where applicable). */
  chainId: number;
  /** Canonical address (lower-cased) or native sentinel. */
  address: string;
  /** Asset classification. */
  kind: AssetKind;
}

/** Canonical sentinel address used to represent a chain's native token. */
export const NATIVE_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

/** Common native-token sentinel spellings that providers return. */
const NATIVE_SENTINELS: ReadonlySet<string> = new Set([
  NATIVE_SENTINEL,
  "0x0000000000000000000000000000000000000000",
  "native",
  "eth",
  "xlm",
  "sol",
]);

/**
 * Known wrapped-native contract addresses per chain ID (lower-cased).
 * Used to map wrapped-native tokens back to their logical native asset.
 */
const WRAPPED_NATIVE_ADDRESSES: Readonly<Record<number, ReadonlySet<string>>> = {
  1: new Set(["0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2"]), // WETH
  10: new Set(["0x4200000000000000000000000000000000000006"]), // WETH (Optimism)
  137: new Set(["0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270"]), // WMATIC
  42161: new Set(["0x82af49447d8a07e3bd95bd0d56f35241523fbab1"]), // WETH (Arbitrum)
  8453: new Set(["0x4200000000000000000000000000000000000006"]), // WETH (Base)
};

/** Whether the given address string is a recognized native-token sentinel. */
export function isNativeSentinel(address: string): boolean {
  return NATIVE_SENTINELS.has(address.trim().toLowerCase());
}

/** Whether the given address is a known wrapped-native contract on `chainId`. */
export function isWrappedNativeAddress(chainId: number, address: string): boolean {
  const set = WRAPPED_NATIVE_ADDRESSES[chainId];
  return set !== undefined && set.has(address.trim().toLowerCase());
}

/**
 * Normalize a raw provider-supplied asset identifier into a {@link CanonicalAssetId}.
 *
 * Native sentinels are mapped to {@link NATIVE_SENTINEL}; wrapped-native contracts
 * are classified as `wrapped-native`; everything else is treated as `erc20`.
 */
export function normalizeAssetId(chainId: number, rawAddress: string): CanonicalAssetId {
  const address = rawAddress.trim().toLowerCase();
  if (isNativeSentinel(address)) {
    return { chainId, address: NATIVE_SENTINEL, kind: "native" };
  }
  if (isWrappedNativeAddress(chainId, address)) {
    return { chainId, address, kind: "wrapped-native" };
  }
  return { chainId, address, kind: "erc20" };
}

/**
 * Map a canonical asset to its logical asset, collapsing wrapped-native tokens
 * onto the native sentinel while preserving the original kind for wrap/unwrap
 * semantics.
 */
export function toLogicalAsset(asset: CanonicalAssetId): CanonicalAssetId {
  if (asset.kind === "wrapped-native") {
    return { chainId: asset.chainId, address: NATIVE_SENTINEL, kind: "native" };
  }
  return asset;
}

/**
 * Whether moving between `from` and `to` requires a wrap or unwrap step.
 * True when one side is native and the other is wrapped-native on the same chain.
 */
export function requiresWrapUnwrap(from: CanonicalAssetId, to: CanonicalAssetId): boolean {
  if (from.chainId !== to.chainId) return false;
  const kinds = new Set([from.kind, to.kind]);
  return kinds.has("native") && kinds.has("wrapped-native");
}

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
  /** Canonical chain-scoped asset identifier, when known. */
  canonicalAsset?: CanonicalAssetId;
  /** Optional asset metadata (contract/mint address, decimals, registry key). */
  assetMetadata?: AssetMetadata;
}

/**
 * Asset metadata used to validate provider data against the supported registry.
 */
export interface AssetMetadata {
  /** Canonical asset symbol (e.g. "USDC"). */
  symbol: string;
  /** Chain the asset lives on. */
  chain: string;
  /** On-chain contract or mint address (may be empty for native assets). */
  address?: string;
  /** Number of decimals for the asset. */
  decimals: number;
  /** Whether the asset is a native gas token for its chain. */
  isNative?: boolean;
  /** Registry key identifying the asset in the supported asset registry. */
  registryKey?: string;
}

/**
 * Validation metadata recorded for a single hop against the supported asset registry.
 */
export interface HopValidation {
  /** Whether the hop passed registry validation. */
  valid: boolean;
  /** Reason the hop was rejected, when `valid` is false. */
  reason?: string;
  /** Canonical source asset resolved for the hop. */
  sourceAsset?: CanonicalAssetId;
  /** Canonical target asset resolved for the hop. */
  targetAsset?: CanonicalAssetId;
  /** Whether the hop requires a wrap/unwrap step. */
  requiresWrapUnwrap?: boolean;
}

/**
 * A weighted edge in the bridge graph — a bridge route between two nodes.
 */
export interface GraphEdge {
  id?: string;
  validUntil?: number;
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
  /** Registry validation metadata for this hop. */
  validation?: HopValidation;
  /** Optional per-hop asset metadata for the source asset. */
  sourceAsset?: AssetMetadata;
  /** Optional per-hop asset metadata for the target asset. */
  targetAsset?: AssetMetadata;
  /** Optional per-hop swap/DEX fee in input asset units. */
  swapFee?: number;
  /** Optional per-hop relayer fee in input asset units. */
  relayerFee?: number;
  /** Optional per-hop price impact in basis points. */
  priceImpactBps?: number;
}

/**
 * Identity of a route — uniquely describes what is being routed.
 */
export interface RoutePathIdentity {
  /** Source chain name (e.g. "stellar"). */
  sourceChain: string;
  /** Destination chain name (e.g. "ethereum"). */
  destinationChain: string;
  /** Source asset symbol. */
  sourceAsset: string;
  /** Destination asset symbol. */
  destinationAsset: string;
  /** Input amount in source asset base units (as a decimal string). */
  amount: string;
  /** Sorted set of bridge providers used by the route. */
  providers: string[];
}

/**
 * Validity window for a quote.
 */
export interface QuoteValidity {
  /** ISO-8601 timestamp when the quote was issued. */
  issuedAt: string;
  /** ISO-8601 timestamp when the quote expires. */
  expiresAt: string;
}

/**
 * End-to-end fee breakdown across all route components.
 */
export interface FeeBreakdown {
  /** Bridge protocol fees in source asset units. */
  bridgeFee: number;
  /** Swap/DEX fees in source asset units. */
  swapFee: number;
  /** Relayer fees in source asset units. */
  relayerFee: number;
  /** Gas cost in source asset units. */
  gasFee: number;
  /** Total of all fee components in source asset units. */
  totalFee: number;
}

/**
 * Gas cost estimates expressed in both source and destination native units.
 */
export interface GasEstimates {
  /** Gas cost in source chain native units. */
  sourceNative: number;
  /** Gas cost in destination chain native units. */
  destinationNative: number;
  /** Source chain native asset symbol (e.g. "XLM"). */
  sourceNativeSymbol: string;
  /** Destination chain native asset symbol (e.g. "ETH"). */
  destinationNativeSymbol: string;
}

/**
 * Reason codes explaining why a route or quote was rejected.
 */
export type RouteRejectionReason =
  | "unsupported-intermediary-token"
  | "unsupported-asset"
  | "unsupported-chain"
  | "price-impact-exceeded"
  | "stale-quote"
  | "insufficient-liquidity"
  | "slippage-exceeded"
  | "provider-error"
  | "provider-timeout"
  | "malformed-provider-response"
  | "simulation-reverted"
  | "max-hops-exceeded"
  | "no-route-found";

/**
 * Telemetry event recording route decision inputs and outcomes (no secrets).
 */
export interface RouteDecisionTelemetry {
  /** Route identity the decision applies to. */
  routeIdentity: RouteIdentity;
  /** Strategy used for the decision. */
  strategy: RoutingStrategy;
  /** Whether a route was selected. */
  accepted: boolean;
  /** Rejection reason codes when not accepted. */
  rejectionReasons?: RouteRejectionReason[];
  /** Selected providers, if any. */
  providers?: string[];
  /** Total hops in the selected route. */
  totalHops?: number;
  /** Total fee in source asset units. */
  totalFee?: number;
  /** Price impact in basis points. */
  priceImpactBps?: number;
  /** Quote validity window, if a quote was produced. */
  validity?: QuoteValidity;
  /** ISO-8601 timestamp when the decision was made. */
  decidedAt: string;
}

/**
 * Breakdown of a route's displayed estimate, distinguishing principal,
 * fees, gas and the minimum amount received after slippage.
 */
export interface RouteEstimate {
  /** Principal amount sent by the user, in input asset units. */
  principal: number;
  /** Total bridge/protocol fees, in input asset units. */
  fees: number;
  /** Estimated gas cost, in input asset units. */
  gas: number;
  /** Minimum amount received after slippage, in output asset units. */
  minimumReceived: number;
  /** Expected amount received before slippage, in output asset units. */
  expectedReceived: number;
  /** Slippage tolerance applied, in basis points. */
  slippageBps: number;
}

/**
 * Result of a path-finding operation.
 */
export interface PathResult {
  /** The sequence of edges forming the path. */
  path: GraphEdge[];
  routeId?: string;
  validFrom?: number;
  validUntil?: number;
  /** Identity of the route. */
  routeIdentity?: RoutePathIdentity;
  /** Explicit principal amount in source asset units. */
  principal?: number;
  /** Total estimated fee across all hops. */
  totalFee: number;
  /** End-to-end fee breakdown across all route components. */
  feeBreakdown?: FeeBreakdown;
  /** Gas cost estimates in source and destination native units. */
  gasEstimates?: GasEstimates;
  /** Total estimated time across all hops in milliseconds. */
  totalLatencyMs: number;
  /** Number of hops (edges) in the path. */
  totalHops: number;
  /** Unique bridge providers used in this path. */
  providers: string[];
  /** Composite score — lower is better (used for sorting). */
  score: number;
  /** Epoch milliseconds when this quote was produced. */
  quotedAt?: number;
  /** Displayed estimate breakdown. */
  estimate?: RouteEstimate;
  /** Per-hop registry validation results, aligned with `path`. */
  hopValidations?: HopValidation[];
  /** Quote validity window. */
  validity?: QuoteValidity;
  /** Slippage tolerance in basis points. */
  slippageBps?: number;
  /** Minimum received amount in destination asset units. */
  minimumReceived?: number;
  /** Aggregate price impact in basis points. */
  priceImpactBps?: number;
  /** Rejection reasons if the route is not acceptable. */
  rejectionReasons?: RouteRejectionReason[];
}

/**
 * Routing strategy selection.
 */
export type RoutingStrategy = "cheapest" | "fastest" | "balanced";

/**
 * Hook for validating assets/chains against the supported registry.
 */
export type SupportedRegistryHook = (asset: AssetMetadata) => boolean;

/**
 * Options for configuring a routing request.
 */
export interface RoutingOptions {
  /** Optimization strategy. */
  strategy: RoutingStrategy;
  /** Maximum acceptable slippage in basis points (default: 100 = 1%). */
  maxSlippageBps?: number;
  /** Route-level maximum acceptable price impact in basis points. */
  maxPriceImpactBps?: number;
  /** Quote time-to-live in milliseconds (default: 30000). */
  quoteTtlMs?: number;
  /** Bridge providers to prefer (will weight edges from these providers lower). */
  preferProviders?: string[];
  /** Bridge providers to exclude from routing. */
  excludeProviders?: string[];
  /** Maximum number of hops allowed (default: 5). */
  maxHops?: number;
  /** Maximum age of a quote in milliseconds before it is considered stale. */
  maxQuoteAgeMs?: number;
  /** Hook validating assets/chains against the supported registry. */
  supportedRegistry?: SupportedRegistryHook;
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
