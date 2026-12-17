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

/** Default maximum price impact (in bps) allowed for a route. */
export const DEFAULT_MAX_PRICE_IMPACT_BPS = 100; // 1%

/** Default timeout for any external (provider/oracle) lookup, in ms. */
export const DEFAULT_LOOKUP_TIMEOUT_MS = 3000;

/** Default gas units assumed per route component when no estimate is available. */
const DEFAULT_GAS_UNITS = 150_000;

/** Default gas price (in gwei) per chain, used when live gas data is unavailable. */
const DEFAULT_GAS_PRICE_GWEI: Record<string, number> = {
  stellar: 0.00001,
  ethereum: 30,
  polygon: 30,
  arbitrum: 0.1,
  optimism: 0.001,
  base: 0.005,
  bsc: 3,
  avalanche: 25,
  gnosis: 2,
  solana: 0.000005,
};

/** Native gas token symbol per chain. */
const NATIVE_TOKEN: Record<string, string> = {
  stellar: "XLM",
  ethereum: "ETH",
  polygon: "MATIC",
  arbitrum: "ETH",
  optimism: "ETH",
  base: "ETH",
  bsc: "BNB",
  avalanche: "AVAX",
  gnosis: "xDAI",
  solana: "SOL",
};

/** Fallback USD price per native token, used when no oracle price is available. */
const DEFAULT_NATIVE_USD_PRICE: Record<string, number> = {
  XLM: 0.1,
  ETH: 3000,
  MATIC: 0.7,
  BNB: 300,
  AVAX: 30,
  xDAI: 1,
  SOL: 150,
};

/** Swap/DEX fee in bps applied when a route includes a swap component. */
const SWAP_FEE_BPS = 30; // 0.30%

/** Relayer fee in bps applied when a route uses a relayer. */
const RELAYER_FEE_BPS = 10; // 0.10%

export interface GasEstimate {
  /** Gas units consumed. */
  gasUnits: number;
  /** Gas price in gwei. */
  gasPriceGwei: number;
  /** Estimated gas cost in the chain's native token units. */
  nativeAmount: number;
  /** Native token symbol. */
  nativeSymbol: string;
  /** Estimated gas cost in USD (using oracle or fallback price). */
  usdAmount: number;
}

export interface FeeBreakdown {
  /** Principal amount being transferred (in asset units). */
  principal: number;
  /** Bridge protocol fee (in asset units). */
  bridgeFee: number;
  /** Swap/DEX fee (in asset units). */
  swapFee: number;
  /** Relayer fee (in asset units). */
  relayerFee: number;
  /** Gas cost on the source chain (in USD). */
  sourceGasUsd: number;
  /** Gas cost on the destination chain (in USD). */
  destinationGasUsd: number;
  /** Total gas cost (in USD). */
  gasUsd: number;
  /** Total fees excluding gas (in asset units). */
  totalFees: number;
  /** Minimum amount received after slippage (in asset units). */
  minimumReceived: number;
  /** Price impact in bps. */
  priceImpactBps: number;
  /** Whether the route exceeds the configured max price impact policy. */
  exceedsMaxPriceImpact: boolean;
  /** Source chain gas estimate. */
  sourceGas: GasEstimate;
  /** Destination chain gas estimate. */
  destinationGas: GasEstimate;
}

export interface RouteCostOptions {
  /** Maximum allowed price impact in bps. Defaults to DEFAULT_MAX_PRICE_IMPACT_BPS. */
  maxPriceImpactBps?: number;
  /** Slippage tolerance in bps used to compute minimum received. Defaults to 50 (0.5%). */
  slippageBps?: number;
  /** Whether the route includes a swap/DEX component. */
  includesSwap?: boolean;
  /** Whether the route uses a relayer. */
  usesRelayer?: boolean;
  /** Optional provider-supplied fee data (treated as untrusted). */
  providerFees?: {
    bridgeFeeBps?: number;
    swapFeeBps?: number;
    relayerFeeBps?: number;
  };
  /** Optional provider-supplied gas data (treated as untrusted). */
  providerGas?: {
    sourceGasUnits?: number;
    destinationGasUnits?: number;
    sourceGasPriceGwei?: number;
    destinationGasPriceGwei?: number;
  };
  /** Optional oracle price lookup (native symbol -> USD). Bounded by timeout. */
  priceOracle?: (symbol: string) => Promise<number>;
  /** Timeout for oracle lookups in ms. */
  lookupTimeoutMs?: number;
}

/** Coerce an untrusted numeric value into a finite, non-negative number, or return fallback. */
function sanitizeNumber(value: unknown, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, max);
}

/** Run an async lookup with a bounded timeout. Rejects on timeout. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error("lookup timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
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
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(`Invalid amount: ${String(amount)}`);
    }
    if (!isSupportedChainAsset(sourceChain, asset)) {
      throw new Error(`Unsupported source chain/asset: ${sourceChain}/${asset}`);
    }
    if (!isSupportedChainAsset(targetChain, asset)) {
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
   * Simulate a liquidity refresh for an edge. In production this would query
   * the actual bridge protocol or liquidity monitoring service.
   */
  async refreshLiquidity(edge: GraphEdge): Promise<number> {
    return edge.liquidity;
  }

  /**
   * Compute route-level price impact in bps from liquidity and amount.
   * Uses a simple constant-product approximation: impact ≈ amount / liquidity.
   * Returns Infinity when liquidity is non-positive so callers can reject.
   */
  computePriceImpactBps(amount: number, liquidity: number): number {
    const safeAmount = sanitizeNumber(amount, 0);
    const safeLiquidity = sanitizeNumber(liquidity, 0);
    if (safeLiquidity <= 0) return Number.POSITIVE_INFINITY;
    return (safeAmount / safeLiquidity) * 10_000;
  }

  /**
   * Estimate gas cost for a chain in native units and USD.
   * Handles missing/malformed gas data safely by falling back to defaults.
   */
  async estimateGas(
    chain: string,
    gasUnitsInput: number | undefined,
    gasPriceGweiInput: number | undefined,
    priceOracle?: (symbol: string) => Promise<number>,
    lookupTimeoutMs: number = DEFAULT_LOOKUP_TIMEOUT_MS,
  ): Promise<GasEstimate> {
    const gasUnits = sanitizeNumber(gasUnitsInput, DEFAULT_GAS_UNITS, 10_000_000);
    const defaultPrice = DEFAULT_GAS_PRICE_GWEI[chain] ?? 20;
    const gasPriceGwei = sanitizeNumber(gasPriceGweiInput, defaultPrice, 10_000);
    // 1 gwei = 1e-9 native token
    const nativeAmount = gasUnits * gasPriceGwei * 1e-9;
    const nativeSymbol = NATIVE_TOKEN[chain] ?? "ETH";

    let usdPrice = DEFAULT_NATIVE_USD_PRICE[nativeSymbol] ?? 1;
    if (priceOracle) {
      try {
        const fetched = await withTimeout(priceOracle(nativeSymbol), lookupTimeoutMs);
        const safePrice = sanitizeNumber(fetched, usdPrice, 1_000_000);
        if (safePrice > 0) usdPrice = safePrice;
      } catch {
        // Oracle failure or timeout: fall back to default price.
      }
    }

    return {
      gasUnits,
      gasPriceGwei,
      nativeAmount,
      nativeSymbol,
      usdAmount: nativeAmount * usdPrice,
    };
  }

  /**
   * Calculate a full end-to-end fee breakdown for a route, including
   * price impact policy checks and gas estimates in source/destination native units.
   */
  async calculateRouteFees(
    asset: string,
    sourceChain: string,
    targetChain: string,
    amount: number,
    liquidity: number,
    options: RouteCostOptions = {},
  ): Promise<FeeBreakdown> {
    const safeAmount = sanitizeNumber(amount, 0);
    const maxImpactBps = sanitizeNumber(options.maxPriceImpactBps, DEFAULT_MAX_PRICE_IMPACT_BPS, 10_000);
    const slippageBps = sanitizeNumber(options.slippageBps, 50, 10_000);
    const lookupTimeoutMs = sanitizeNumber(options.lookupTimeoutMs, DEFAULT_LOOKUP_TIMEOUT_MS, 60_000);

    // Sanitize untrusted provider fee data.
    const bridgeFeeBps = sanitizeNumber(options.providerFees?.bridgeFeeBps, BRIDGE_FEE_BPS, 10_000);
    const swapFeeBps = options.includesSwap
      ? sanitizeNumber(options.providerFees?.swapFeeBps, SWAP_FEE_BPS, 10_000)
      : 0;
    const relayerFeeBps = options.usesRelayer
      ? sanitizeNumber(options.providerFees?.relayerFeeBps, RELAYER_FEE_BPS, 10_000)
      : 0;

    const bridgeFee = safeAmount * (bridgeFeeBps / 10_000);
    const swapFee = safeAmount * (swapFeeBps / 10_000);
    const relayerFee = safeAmount * (relayerFeeBps / 10_000);
    const totalFees = bridgeFee + swapFee + relayerFee;

    const priceImpactBps = this.computePriceImpactBps(safeAmount, liquidity);
    const exceedsMaxPriceImpact = !Number.isFinite(priceImpactBps) || priceImpactBps > maxImpactBps;

    const [sourceGas, destinationGas] = await Promise.all([
      this.estimateGas(
        sourceChain,
        options.providerGas?.sourceGasUnits,
        options.providerGas?.sourceGasPriceGwei,
        options.priceOracle,
        lookupTimeoutMs,
      ),
      this.estimateGas(
        targetChain,
        options.providerGas?.destinationGasUnits,
        options.providerGas?.destinationGasPriceGwei,
        options.priceOracle,
        lookupTimeoutMs,
      ),
    ]);

    const gasUsd = sourceGas.usdAmount + destinationGas.usdAmount;
    const netAmount = Math.max(0, safeAmount - totalFees);
    const minimumReceived = netAmount * (1 - slippageBps / 10_000);

    return {
      principal: safeAmount,
      bridgeFee,
      swapFee,
      relayerFee,
      sourceGasUsd: sourceGas.usdAmount,
      destinationGasUsd: destinationGas.usdAmount,
      gasUsd,
      totalFees,
      minimumReceived,
      priceImpactBps,
      exceedsMaxPriceImpact,
      sourceGas,
      destinationGas,
    };
  }
}
