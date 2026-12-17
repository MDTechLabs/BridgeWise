/**
 * Cost calculator for cross-chain bridge routes.
 *
 * Calculates edge weights (fee, latency, liquidity) between chain/asset pairs
 * by estimating network fees, bridge protocol fees, and transfer times.
 *
 * @example
 * ```ts
 * const calculator = new CostCalculator();
 * const edge = await calculator.calculateEdgeCost("USDC", "stellar", "ethereum", 1000);
 * ```
 */

import { GraphEdge } from "./types";

const BASE_NETWORK_FEE = 0.001;
const BRIDGE_FEE_BPS = 5; // 0.05%
const DEFAULT_QUOTE_TTL_MS = 30_000;
const DEFAULT_SLIPPAGE_BPS = 50; // 0.5%
const MAX_SLIPPAGE_BPS = 1_000; // 10% hard cap on untrusted slippage input
const MAX_QUOTE_TTL_MS = 5 * 60_000;

/**
 * Structured, explainable estimate for a route. All monetary values are in
 * the asset's base units (same unit as the requested `amount`).
 */
export interface RouteEstimate {
  /** Route identity derived from asset, chains and provider. */
  routeId: string;
  asset: string;
  sourceChain: string;
  targetChain: string;
  provider: string;
  /** Amount the user sends (principal). */
  principal: number;
  /** Bridge protocol fee. */
  protocolFee: number;
  /** Network/gas fee estimate. */
  networkFee: number;
  /** Total fees (protocol + network). */
  totalFee: number;
  /** Slippage tolerance applied, in basis points. */
  slippageBps: number;
  /** Worst-case amount received after fees and slippage. */
  minimumReceived: number;
  /** Expected amount received before slippage. */
  expectedReceived: number;
  /** Quote issuance timestamp (ms since epoch). */
  issuedAt: number;
  /** Quote expiry timestamp (ms since epoch). */
  expiresAt: number;
}

export interface QuoteValidityOptions {
  /** Quote time-to-live in ms. Clamped to [1, MAX_QUOTE_TTL_MS]. */
  ttlMs?: number;
  /** Slippage tolerance in bps. Clamped to [0, MAX_SLIPPAGE_BPS]. */
  slippageBps?: number;
  /** Injectable clock for deterministic tests. */
  now?: number;
}

/** Supported chains and the assets each supports. Untrusted input is validated against this. */
export const SUPPORTED_CHAIN_ASSETS: Record<string, readonly string[]> = {
  stellar: ["USDC", "XLM", "EURC"],
  ethereum: ["USDC", "USDT", "DAI", "WETH", "WBTC"],
  polygon: ["USDC", "USDT", "DAI", "WETH"],
  arbitrum: ["USDC", "USDT", "DAI", "WETH"],
  optimism: ["USDC", "USDT", "DAI", "WETH"],
  base: ["USDC", "USDT", "DAI", "WETH"],
  bsc: ["USDC", "USDT", "BUSD", "WBNB"],
  avalanche: ["USDC", "USDT", "DAI", "WAVAX"],
  gnosis: ["USDC", "WXDAI"],
  solana: ["USDC", "USDT", "SOL"],
};

export function isSupportedChainAsset(chain: string, asset: string): boolean {
  const assets = SUPPORTED_CHAIN_ASSETS[chain];
  return Array.isArray(assets) && assets.includes(asset);
}

export function buildRouteId(asset: string, sourceChain: string, targetChain: string, provider: string): string {
  return `${asset}:${sourceChain}->${targetChain}:${provider}`;
}

export function isQuoteExpired(estimate: Pick<RouteEstimate, "expiresAt">, now: number = Date.now()): boolean {
  return !Number.isFinite(estimate.expiresAt) || now >= estimate.expiresAt;
}

/**
 * Canonical asset identifiers. Native tokens and their wrapped counterparts are
 * normalized to a single canonical symbol so that route identity is stable
 * regardless of how a provider or caller spells the asset.
 */
const NATIVE_ASSET_ALIASES: Record<string, string> = {
  eth: "ETH",
  ether: "ETH",
  "native:eth": "ETH",
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee": "ETH",
  wei: "ETH",
  xlm: "XLM",
  lumens: "XLM",
  "native:xlm": "XLM",
  sol: "SOL",
  "native:sol": "SOL",
  matic: "MATIC",
  pol: "MATIC",
  "native:matic": "MATIC",
  bnb: "BNB",
  "native:bnb": "BNB",
  avax: "AVAX",
  "native:avax": "AVAX",
  xdai: "XDAI",
  "native:xdai": "XDAI",
};

const WRAPPED_ASSET_ALIASES: Record<string, string> = {
  weth: "WETH",
  "wrapped:eth": "WETH",
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": "WETH",
  wxlm: "WXLM",
  "wrapped:xlm": "WXLM",
  wsol: "WSOL",
  "wrapped:sol": "WSOL",
  wmatic: "WMATIC",
  "wrapped:matic": "WMATIC",
  wbnb: "WBNB",
  "wrapped:bnb": "WBNB",
  wavax: "WAVAX",
  "wrapped:avax": "WAVAX",
  wxdai: "WXDAI",
  "wrapped:xdai": "WXDAI",
};

/**
 * Supported asset registry. Only assets listed here may be routed.
 * Keys are canonical symbols; values are the chains on which they are supported.
 */
const SUPPORTED_ASSETS: Record<string, readonly string[]> = {
  ETH: ["ethereum", "arbitrum", "optimism", "base"],
  WETH: ["ethereum", "arbitrum", "optimism", "base"],
  USDC: ["ethereum", "polygon", "arbitrum", "optimism", "base", "avalanche", "solana", "stellar"],
  USDT: ["ethereum", "polygon", "arbitrum", "optimism", "bsc", "avalanche", "solana"],
  DAI: ["ethereum", "polygon", "arbitrum", "optimism", "gnosis"],
  XLM: ["stellar"],
  WXLM: ["stellar"],
  SOL: ["solana"],
  WSOL: ["solana"],
  MATIC: ["polygon"],
  WMATIC: ["polygon"],
  BNB: ["bsc"],
  WBNB: ["bsc"],
  AVAX: ["avalanche"],
  WAVAX: ["avalanche"],
  XDAI: ["gnosis"],
  WXDAI: ["gnosis"],
};

/**
 * Normalize an asset identifier to its canonical symbol. Native and wrapped
 * native aliases are collapsed onto their canonical form. Returns null when
 * the identifier is malformed or unknown.
 */
export function normalizeAssetId(asset: string): string | null {
  if (typeof asset !== "string") return null;
  const trimmed = asset.trim();
  if (trimmed.length === 0) return null;
  const lower = trimmed.toLowerCase();
  if (NATIVE_ASSET_ALIASES[lower]) return NATIVE_ASSET_ALIASES[lower];
  if (WRAPPED_ASSET_ALIASES[lower]) return WRAPPED_ASSET_ALIASES[lower];
  const upper = trimmed.toUpperCase();
  if (SUPPORTED_ASSETS[upper]) return upper;
  return null;
}

/**
 * Validate that a chain is supported by the registry.
 */
export function isSupportedChain(chain: string): boolean {
  if (typeof chain !== "string") return false;
  return Object.hasOwn(SUPPORTED_CHAIN_ASSETS, chain.trim().toLowerCase());
}

/**
 * Validate that a canonical asset is supported on a given chain.
 */
export function isAssetSupportedOnChain(asset: string, chain: string): boolean {
  const canonical = normalizeAssetId(asset);
  if (!canonical) return false;
  const normalizedChain = chain.trim().toLowerCase();
  const chains = SUPPORTED_ASSETS[canonical];
  return !!chains && chains.includes(normalizedChain);
}

/**
 * Structured cost breakdown for a route edge. Separates principal from fees
 * and gas so that displayed estimates are explainable.
 */
export interface CostBreakdown {
  asset: string;
  sourceChain: string;
  targetChain: string;
  principal: number;
  bridgeFee: number;
  networkFee: number;
  gasFee: number;
  totalFee: number;
  minimumReceived: number;
  slippageBps: number;
}

export class UnsupportedRouteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedRouteError";
  }
}

interface ChainLatencyConfig {
  networkSeconds: number;
  confirmationSeconds: number;
}

const CHAIN_LATENCIES: Record<string, ChainLatencyConfig> = {
  stellar: { networkSeconds: 2, confirmationSeconds: 5 },
  ethereum: { networkSeconds: 12, confirmationSeconds: 60 },
  polygon: { networkSeconds: 2, confirmationSeconds: 20 },
  arbitrum: { networkSeconds: 1, confirmationSeconds: 15 },
  optimism: { networkSeconds: 1, confirmationSeconds: 15 },
  base: { networkSeconds: 1, confirmationSeconds: 15 },
  bsc: { networkSeconds: 3, confirmationSeconds: 10 },
  avalanche: { networkSeconds: 2, confirmationSeconds: 10 },
  gnosis: { networkSeconds: 5, confirmationSeconds: 15 },
  solana: { networkSeconds: 1, confirmationSeconds: 5 },
};

const BRIDGE_PROCESSING_SECONDS = 5;

/**
 * Calculates route costs between chain/asset pairs.
 */
export class CostCalculator {
  /**
   * Calculate the edge cost between two chains for a given asset and amount.
   * Validates chain/asset inputs against the supported registry and rejects
   * malformed or untrusted values.
   */
  async calculateEdgeCost(
    asset: string,
    sourceChain: string,
    targetChain: string,
    amount: number,
    provider?: string,
  ): Promise<GraphEdge> {
    if (typeof sourceChain !== "string" || typeof targetChain !== "string") {
      throw new UnsupportedRouteError("Source and target chains must be strings");
    }
    asset = normalizeAssetId(asset) ?? asset;
    sourceChain = sourceChain.trim().toLowerCase();
    targetChain = targetChain.trim().toLowerCase();
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Invalid amount: ${String(amount)}`);
    }
    if (!isSupportedChainAsset(sourceChain, asset) && !isAssetSupportedOnChain(asset, sourceChain)) {
      throw new Error(`Unsupported source chain/asset: ${sourceChain}/${asset}`);
    }
    if (!isSupportedChainAsset(targetChain, asset) && !isAssetSupportedOnChain(asset, targetChain)) {
      throw new Error(`Unsupported target chain/asset: ${targetChain}/${asset}`);
    }

    const sourceLatency = CHAIN_LATENCIES[sourceChain] ?? { networkSeconds: 10, confirmationSeconds: 30 };
    const targetLatency = CHAIN_LATENCIES[targetChain] ?? { networkSeconds: 10, confirmationSeconds: 30 };

    const networkFee = BASE_NETWORK_FEE;
    const bridgeFee = amount * (BRIDGE_FEE_BPS / 10000);
    const totalFee = networkFee + bridgeFee;

    const latencyMs =
      (sourceLatency.networkSeconds +
        sourceLatency.confirmationSeconds +
        targetLatency.networkSeconds +
        BRIDGE_PROCESSING_SECONDS) *
      1000;

    return {
      sourceNode: `${asset}:${sourceChain}`,
      targetNode: `${asset}:${targetChain}`,
      provider: provider ?? "unknown",
      fee: totalFee,
      latencyMs,
      liquidity: 10000,
      isActive: true,
    };
  }

  /**
   * Calculate a structured cost breakdown for a route edge, validating the
   * asset and chains against the supported registry. Throws
   * UnsupportedRouteError for malformed or unsupported inputs.
   */
  calculateCostBreakdown(
    asset: string,
    sourceChain: string,
    targetChain: string,
    amount: number,
    slippageBps = 50,
  ): CostBreakdown {
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) {
      throw new UnsupportedRouteError(`Invalid amount: ${String(amount)}`);
    }
    if (typeof sourceChain !== "string" || typeof targetChain !== "string") {
      throw new UnsupportedRouteError("Source and target chains must be strings");
    }
    const normalizedSource = sourceChain.trim().toLowerCase();
    const normalizedTarget = targetChain.trim().toLowerCase();
    if (!isSupportedChain(normalizedSource)) {
      throw new UnsupportedRouteError(`Unsupported source chain: ${sourceChain}`);
    }
    if (!isSupportedChain(normalizedTarget)) {
      throw new UnsupportedRouteError(`Unsupported target chain: ${targetChain}`);
    }
    const canonicalAsset = normalizeAssetId(asset);
    if (!canonicalAsset) {
      throw new UnsupportedRouteError(`Unsupported or malformed asset: ${asset}`);
    }
    if (!isAssetSupportedOnChain(canonicalAsset, normalizedSource)) {
      throw new UnsupportedRouteError(`Asset ${canonicalAsset} is not supported on ${normalizedSource}`);
    }
    if (!isAssetSupportedOnChain(canonicalAsset, normalizedTarget)) {
      throw new UnsupportedRouteError(`Asset ${canonicalAsset} is not supported on ${normalizedTarget}`);
    }
    if (typeof slippageBps !== "number" || !Number.isFinite(slippageBps) || slippageBps < 0 || slippageBps > 10000) {
      throw new UnsupportedRouteError(`Invalid slippage: ${String(slippageBps)}`);
    }

    const networkFee = BASE_NETWORK_FEE;
    const gasFee = BASE_NETWORK_FEE;
    const bridgeFee = amount * (BRIDGE_FEE_BPS / 10000);
    const totalFee = networkFee + gasFee + bridgeFee;
    const minimumReceived = Math.max(0, amount - totalFee - amount * (slippageBps / 10000));

    return {
      asset: canonicalAsset,
      sourceChain: normalizedSource,
      targetChain: normalizedTarget,
      principal: amount,
      bridgeFee,
      networkFee,
      gasFee,
      totalFee,
      minimumReceived,
      slippageBps,
    };
  }

  /**
   * Produce a structured, explainable estimate with a bounded validity window.
   * Provider-supplied values are treated as untrusted: slippage and TTL are
   * clamped to safe bounds and chain/asset inputs are validated.
   */
  async calculateEstimate(
    asset: string,
    sourceChain: string,
    targetChain: string,
    amount: number,
    provider?: string,
    options: QuoteValidityOptions = {},
  ): Promise<RouteEstimate> {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Invalid amount: ${String(amount)}`);
    }
    if (!isSupportedChainAsset(sourceChain, asset)) {
      throw new Error(`Unsupported source chain/asset: ${sourceChain}/${asset}`);
    }
    if (!isSupportedChainAsset(targetChain, asset)) {
      throw new Error(`Unsupported target chain/asset: ${targetChain}/${asset}`);
    }

    const now = Number.isFinite(options.now) ? (options.now as number) : Date.now();
    const rawTtl = options.ttlMs;
    const ttlMs =
      typeof rawTtl === "number" && Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.min(rawTtl, MAX_QUOTE_TTL_MS)
        : DEFAULT_QUOTE_TTL_MS;
    const rawSlippage = options.slippageBps;
    const slippageBps =
      typeof rawSlippage === "number" && Number.isFinite(rawSlippage) && rawSlippage >= 0
        ? Math.min(rawSlippage, MAX_SLIPPAGE_BPS)
        : DEFAULT_SLIPPAGE_BPS;

    const resolvedProvider = provider ?? "unknown";
    const edge = await this.calculateEdgeCost(asset, sourceChain, targetChain, amount, resolvedProvider);

    const protocolFee = amount * (BRIDGE_FEE_BPS / 10000);
    const networkFee = BASE_NETWORK_FEE;
    const totalFee = protocolFee + networkFee;
    const expectedReceived = Math.max(0, amount - totalFee);
    const minimumReceived = Math.max(0, expectedReceived * (1 - slippageBps / 10000));

    return {
      routeId: buildRouteId(asset, sourceChain, targetChain, resolvedProvider),
      asset,
      sourceChain,
      targetChain,
      provider: resolvedProvider,
      principal: amount,
      protocolFee,
      networkFee,
      totalFee,
      slippageBps,
      minimumReceived,
      expectedReceived,
      issuedAt: now,
      expiresAt: now + ttlMs,
    };
  }

  /**
   * Calculate multiple edges in parallel.
   */
  async calculateEdges(
    routes: Array<{ asset: string; sourceChain: string; targetChain: string; amount: number; provider?: string }>,
  ): Promise<GraphEdge[]> {
    return Promise.all(
      routes.map((r) => this.calculateEdgeCost(r.asset, r.sourceChain, r.targetChain, r.amount, r.provider)),
    );
  }

  /**
   * Calculate structured breakdowns for multiple routes in parallel.
   */
  calculateBreakdowns(
    routes: Array<{ asset: string; sourceChain: string; targetChain: string; amount: number; slippageBps?: number }>,
  ): CostBreakdown[] {
    return routes.map((r) =>
      this.calculateCostBreakdown(r.asset, r.sourceChain, r.targetChain, r.amount, r.slippageBps),
    );
  }

  /**
   * Simulate a liquidity refresh for an edge. In production this would query
   * the actual bridge protocol or liquidity monitoring service.
   */
  async refreshLiquidity(edge: GraphEdge): Promise<number> {
    return edge.liquidity;
  }
}
