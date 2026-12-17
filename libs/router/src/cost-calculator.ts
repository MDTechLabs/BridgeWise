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

const SUPPORTED_CHAINS: readonly string[] = Object.keys(CHAIN_LATENCIES);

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
  return SUPPORTED_CHAINS.includes(chain.trim().toLowerCase());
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
   */
  async calculateEdgeCost(
    asset: string,
    sourceChain: string,
    targetChain: string,
    amount: number,
    provider?: string,
  ): Promise<GraphEdge> {
    const breakdown = this.calculateCostBreakdown(asset, sourceChain, targetChain, amount);
    const sourceLatency = CHAIN_LATENCIES[breakdown.sourceChain] ?? { networkSeconds: 10, confirmationSeconds: 30 };
    const targetLatency = CHAIN_LATENCIES[breakdown.targetChain] ?? { networkSeconds: 10, confirmationSeconds: 30 };

    const latencyMs =
      (sourceLatency.networkSeconds +
        sourceLatency.confirmationSeconds +
        targetLatency.networkSeconds +
        BRIDGE_PROCESSING_SECONDS) *
      1000;

    return {
      sourceNode: `${breakdown.asset}:${breakdown.sourceChain}`,
      targetNode: `${breakdown.asset}:${breakdown.targetChain}`,
      provider: provider ?? "unknown",
      fee: breakdown.totalFee,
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
