export interface RouteQuote {
  id: string;
  provider: string;
  fromChain: string;
  toChain: string;
  fromToken: string;
  toToken: string;
  inputAmount: string;
  outputAmount: string;
  outputTokenDecimals: number; // e.g., 18 for EVM, 6 for Soroban/Stellar
  gasFee: {
    amount: string;
    decimals: number;
    exchangeRateToUsd?: number; // USD per gas token unit
  };
  estimatedTimeSeconds: number;
  availableLiquidity?: string;
  status: 'success' | 'failed' | 'no_liquidity';
  /** Optional provider fee breakdown (distinct from gas). */
  providerFee?: {
    amount: string;
    decimals: number;
    exchangeRateToUsd?: number;
  };
  /** Optional slippage tolerance in basis points. */
  slippageBps?: number;
  /** Optional intermediary tokens traversed by the route (hop tokens). */
  intermediaryTokens?: string[];
  /** Optional list of supported intermediary tokens; when provided, routes using others are rejected. */
  supportedIntermediaryTokens?: string[];
  /** Route-level maximum price impact policy, expressed as a percentage (e.g. 1.5 = 1.5%). */
  maxPriceImpactPercent?: number;
  /** Observed price impact of this route, expressed as a percentage. */
  priceImpactPercent?: number;
  /** ISO timestamp or epoch ms after which the quote is no longer valid. */
  validUntil?: string | number;
  /** Minimum amount the user is guaranteed to receive, in output token base units. */
  minReceivedAmount?: string;
  /** Estimated destination output before fees/slippage, in output token base units. */
  estimatedOutputAmount?: string;
  /** Guaranteed destination output after fees/slippage, in output token base units. */
  minimumOutputAmount?: string;
  /** Slippage tolerance in basis points. */
  slippageBps?: number;
  /** End-to-end fee breakdown across all route components. */
  fees?: {
    bridgeFee?: { amount: string; decimals: number; exchangeRateToUsd?: number };
    swapFee?: { amount: string; decimals: number; exchangeRateToUsd?: number };
    relayerFee?: { amount: string; decimals: number; exchangeRateToUsd?: number };
    gasFee?: { amount: string; decimals: number; exchangeRateToUsd?: number };
  };
  /** Gas cost estimates expressed in source and destination native units. */
  gasEstimates?: {
    sourceNative: { amount: string; decimals: number; symbol?: string; exchangeRateToUsd?: number };
    destinationNative: { amount: string; decimals: number; symbol?: string; exchangeRateToUsd?: number };
  };
}

export type SortCriteria = 'highest_output' | 'lowest_gas' | 'shortest_time';

export interface SupportedAsset {
  chain: string;
  /** Canonical asset identifier (e.g. "native", "wrapped-native", or contract address). */
  asset: string;
  decimals: number;
  /** Whether this asset is a wrapped representation of the chain's native token. */
  isWrappedNative?: boolean;
}

export interface SupportedAssetRegistry {
  chains: Record<string, { assets: SupportedAsset[] }>;
}

export interface QuoteValidationResult {
  valid: boolean;
  reasons: string[];
  normalizedFromAsset?: string;
  normalizedToAsset?: string;
}

export interface QuoteComparisonSnapshot {
  id: string;
  provider: string;
  fromChain: string;
  toChain: string;
  fromAsset: string;
  toAsset: string;
  principal: string;
  providerFee: string;
  gasFee: string;
  minReceived: string;
  estimatedTimeSeconds: number;
  validUntil?: number;
  status: RouteQuote['status'];
  valid: boolean;
  reasons: string[];
}

const NATIVE_ALIASES = new Set(['native', 'eth', 'sol', 'xlm', 'bnb', 'matic', 'avax', 'native-token']);
const WRAPPED_NATIVE_ALIASES = new Set([
  'wrapped-native',
  'weth',
  'wrapped-eth',
  'wrapped-ether',
  'wsol',
  'wrapped-sol',
  'wbnb',
  'wmatic',
  'wavax',
]);

export interface SortOptions {
  /** Current time used to evaluate quote validity windows. Defaults to Date.now(). */
  now?: number;
  /** Default maximum price impact percentage applied when a route does not specify its own. */
  defaultMaxPriceImpactPercent?: number;
  /** Supported intermediary tokens applied when a route does not specify its own list. */
  supportedIntermediaryTokens?: string[];
}

export class RouteSorter {
  /**
   * Normalize token raw amount string to a base floating number accounting for decimals.
   */
  static normalizeAmount(amountStr: string, decimals: number): number {
    const parsed = parseFloat(amountStr);
    if (isNaN(parsed) || parsed < 0) return 0;
    // If input is already formatted (e.g. "100.5"), use parsed directly.
    // If it's represented as base units (e.g. big int string), scale accordingly.
    if (amountStr.includes('.')) {
      return parsed;
    }
    return parsed / Math.pow(10, decimals);
  }

  /**
   * Calculate normalized gas fee in USD.
   */
  static calculateGasFeeUsd(gasFee: RouteQuote['gasFee']): number {
    const rawFee = this.normalizeAmount(gasFee.amount, gasFee.decimals);
    const rate = gasFee.exchangeRateToUsd ?? 1.0;
    return rawFee * rate;
  }

  /**
   * Normalize a native-token or wrapped-native asset identifier to a canonical form.
   * Returns the canonical identifier, or the trimmed lowercase input if not recognized.
   */
  static normalizeAssetIdentifier(asset: string): string {
    const trimmed = (asset ?? '').trim().toLowerCase();
    if (!trimmed) return '';
    if (NATIVE_ALIASES.has(trimmed)) return 'native';
    if (WRAPPED_NATIVE_ALIASES.has(trimmed)) return 'wrapped-native';
    return trimmed;
  }

  /**
   * Validate a single quote against the supported chain/asset registry and
   * structural/time constraints. External provider data is treated as untrusted.
   */
  static validateQuote(
    quote: RouteQuote,
    registry: SupportedAssetRegistry,
    now: number = Date.now(),
  ): QuoteValidationResult {
    const reasons: string[] = [];

    if (!quote || typeof quote !== 'object') {
      return { valid: false, reasons: ['malformed_quote'] };
    }

    if (!quote.id || !quote.provider) {
      reasons.push('missing_identity');
    }

    if (quote.status !== 'success') {
      reasons.push(`status_${quote.status ?? 'unknown'}`);
    }

    if (this.isStale(quote, { now })) {
      reasons.push('stale_quote');
    }

    const fromChainEntry = registry?.chains?.[quote.fromChain];
    const toChainEntry = registry?.chains?.[quote.toChain];
    if (!fromChainEntry) reasons.push('unsupported_from_chain');
    if (!toChainEntry) reasons.push('unsupported_to_chain');

    const normalizedFromAsset = this.normalizeAssetIdentifier(quote.fromToken);
    const normalizedToAsset = this.normalizeAssetIdentifier(quote.toToken);

    if (fromChainEntry) {
      const supported = fromChainEntry.assets.some(
        (a) => this.normalizeAssetIdentifier(a.asset) === normalizedFromAsset,
      );
      if (!supported) reasons.push('unsupported_from_asset');
    }
    if (toChainEntry) {
      const supported = toChainEntry.assets.some(
        (a) => this.normalizeAssetIdentifier(a.asset) === normalizedToAsset,
      );
      if (!supported) reasons.push('unsupported_to_asset');
    }

    // Structural validation of amounts and fees.
    const inputNum = parseFloat(quote.inputAmount);
    const outputNum = parseFloat(quote.outputAmount);
    if (!isFinite(inputNum) || inputNum <= 0) reasons.push('invalid_input_amount');
    if (!isFinite(outputNum) || outputNum <= 0) reasons.push('invalid_output_amount');

    if (!quote.gasFee || !isFinite(parseFloat(quote.gasFee.amount))) {
      reasons.push('invalid_gas_fee');
    }

    if (quote.providerFee && !isFinite(parseFloat(quote.providerFee.amount))) {
      reasons.push('invalid_provider_fee');
    }

    if (quote.minReceivedAmount !== undefined) {
      const minNum = parseFloat(quote.minReceivedAmount);
      if (!isFinite(minNum) || minNum < 0) reasons.push('invalid_min_received');
      if (isFinite(minNum) && isFinite(outputNum) && minNum > outputNum) {
        reasons.push('min_received_exceeds_output');
      }
    }

    if (quote.availableLiquidity !== undefined) {
      const liq = parseFloat(quote.availableLiquidity);
      if (!isFinite(liq) || liq <= 0) reasons.push('low_liquidity');
    }

    return {
      valid: reasons.length === 0,
      reasons,
      normalizedFromAsset,
      normalizedToAsset,
    };
  }

  /**
   * Build a deterministic comparison snapshot preserving principal, fees, gas,
   * and minimum received as separate fields.
   */
  static buildSnapshot(
    quote: RouteQuote,
    registry: SupportedAssetRegistry,
    now: number = Date.now(),
  ): QuoteComparisonSnapshot {
    const validation = this.validateQuote(quote, registry, now);
    const providerFee = quote.providerFee
      ? this.normalizeAmount(quote.providerFee.amount, quote.providerFee.decimals).toString()
      : '0';
    const gasFee = this.normalizeAmount(quote.gasFee.amount, quote.gasFee.decimals).toString();
    const minReceived =
      quote.minReceivedAmount !== undefined
        ? quote.minReceivedAmount
        : quote.outputAmount;

    return {
      id: quote.id,
      provider: quote.provider,
      fromChain: quote.fromChain,
      toChain: quote.toChain,
      fromAsset: validation.normalizedFromAsset ?? this.normalizeAssetIdentifier(quote.fromToken),
      toAsset: validation.normalizedToAsset ?? this.normalizeAssetIdentifier(quote.toToken),
      principal: quote.inputAmount,
      providerFee,
      gasFee,
      minReceived,
      estimatedTimeSeconds: quote.estimatedTimeSeconds,
      validUntil: typeof quote.validUntil === "string" ? Date.parse(quote.validUntil) : quote.validUntil,
      status: quote.status,
      valid: validation.valid,
      reasons: validation.reasons,
    };
  }

  /**
   * Calculate the end-to-end fee total in USD across all route components.
   */
  static calculateEndToEndFeesUsd(route: RouteQuote): number {
    const fees = route.fees;
    if (!fees) {
      return this.calculateGasFeeUsd(route.gasFee);
    }
    const components = [fees.bridgeFee, fees.swapFee, fees.relayerFee, fees.gasFee];
    return components.reduce((total, fee) => {
      if (!fee) return total;
      const raw = this.normalizeAmount(fee.amount, fee.decimals);
      const rate = fee.exchangeRateToUsd ?? 1.0;
      return total + raw * rate;
    }, 0);
  }

  /**
   * Calculate gas cost in USD using dual-unit gas estimates when available,
   * falling back to the legacy gasFee field.
   */
  static calculateDualUnitGasUsd(route: RouteQuote): number {
    if (route.gasEstimates) {
      const source = route.gasEstimates.sourceNative;
      const destination = route.gasEstimates.destinationNative;
      const sourceUsd =
        this.normalizeAmount(source.amount, source.decimals) * (source.exchangeRateToUsd ?? 1.0);
      const destUsd =
        this.normalizeAmount(destination.amount, destination.decimals) *
        (destination.exchangeRateToUsd ?? 1.0);
      return sourceUsd + destUsd;
    }
    return this.calculateGasFeeUsd(route.gasFee);
  }

  /**
   * Determine whether a route uses any unsupported intermediary tokens.
   */
  static hasUnsupportedIntermediaryTokens(route: RouteQuote, options: SortOptions = {}): boolean {
    const intermediaries = route.intermediaryTokens ?? [];
    if (intermediaries.length === 0) return false;
    const supported = route.supportedIntermediaryTokens ?? options.supportedIntermediaryTokens;
    if (!supported) return false;
    const supportedSet = new Set(supported);
    return intermediaries.some((token) => !supportedSet.has(token));
  }

  /**
   * Determine whether a route exceeds the configured maximum price impact policy.
   */
  static exceedsMaxPriceImpact(route: RouteQuote, options: SortOptions = {}): boolean {
    const impact = route.priceImpactPercent;
    if (impact === undefined) return false;
    const maxImpact = route.maxPriceImpactPercent ?? options.defaultMaxPriceImpactPercent;
    if (maxImpact === undefined) return false;
    return impact > maxImpact;
  }

  /**
   * Determine whether a route's validity window has expired.
   */
  static isStale(route: RouteQuote, options: SortOptions = {}): boolean {
    if (route.validUntil === undefined) return false;
    const now = options.now ?? Date.now();
    const validUntil =
      typeof route.validUntil === 'number' ? route.validUntil : Date.parse(route.validUntil);
    if (isNaN(validUntil)) return true;
    return !Number.isFinite(validUntil) || now >= validUntil;
  }

  /**
   * Reject quotes that do not provide a valid, enforceable destination minimum.
   */
  static hasEnforceableMinimumOutput(route: RouteQuote): boolean {
    const estimated = route.estimatedOutputAmount ?? route.outputAmount;
    const minimum = route.minimumOutputAmount ?? route.minReceivedAmount;
    if (!minimum || minimum.trim() === '') return false;

    const estimatedValue = this.normalizeAmount(estimated, route.outputTokenDecimals);
    const minimumValue = this.normalizeAmount(minimum, route.outputTokenDecimals);
    if (!Number.isFinite(estimatedValue) || !Number.isFinite(minimumValue) ||
        estimatedValue <= 0 || minimumValue <= 0 || minimumValue > estimatedValue) {
      return false;
    }

    if (route.slippageBps !== undefined &&
        (!Number.isInteger(route.slippageBps) || route.slippageBps < 0 || route.slippageBps > 10000)) {
      return false;
    }
    return true;
  }

  /**
   * Sort routes by given criteria, safely filtering or ranking failed/zero-liquidity,
   * stale, unsupported-intermediary and excessive-price-impact quotes last.
   */
  static sortRoutes(
    routes: RouteQuote[],
    criteria: SortCriteria = 'highest_output',
    registryOrOptions: SupportedAssetRegistry | SortOptions = {},
    now: number = Date.now(),
  ): RouteQuote[] {
    const registry = "chains" in registryOrOptions ? registryOrOptions : undefined;
    const options: SortOptions = "chains" in registryOrOptions ? { now } : registryOrOptions;
    const validRoutes: RouteQuote[] = [];
    const invalidRoutes: RouteQuote[] = [];

    for (const route of routes) {
      const liquidity = route.availableLiquidity ? parseFloat(route.availableLiquidity) : Infinity;
      const isInvalid =
        route.status !== 'success' ||
        liquidity <= 0 ||
        !this.hasEnforceableMinimumOutput(route) ||
        this.hasUnsupportedIntermediaryTokens(route, options) ||
        this.exceedsMaxPriceImpact(route, options) ||
        this.isStale(route, options) ||
        (registry !== undefined && !this.validateQuote(route, registry, options.now ?? now).valid);
      if (isInvalid) {
        invalidRoutes.push(route);
      } else {
        validRoutes.push(route);
      }
    }

    validRoutes.sort((a, b) => {
      if (criteria === 'highest_output') {
        const outA = this.normalizeAmount(a.outputAmount, a.outputTokenDecimals);
        const outB = this.normalizeAmount(b.outputAmount, b.outputTokenDecimals);
        if (outB !== outA) return outB - outA;
      }
      else if (criteria === 'lowest_gas') {
        const gasA = this.calculateDualUnitGasUsd(a);
        const gasB = this.calculateDualUnitGasUsd(b);
        if (gasA !== gasB) return gasA - gasB;
      }
      else if (criteria === 'shortest_time') {
        if (a.estimatedTimeSeconds !== b.estimatedTimeSeconds) {
          return a.estimatedTimeSeconds - b.estimatedTimeSeconds;
        }
      }
      // Documented tie-breakers: minimum output, fee, time, provider, route id.
      const minA = this.normalizeAmount(a.minimumOutputAmount ?? a.minReceivedAmount ?? '0', a.outputTokenDecimals);
      const minB = this.normalizeAmount(b.minimumOutputAmount ?? b.minReceivedAmount ?? '0', b.outputTokenDecimals);
      if (minB !== minA) return minB - minA;
      const feeA = this.calculateDualUnitGasUsd(a);
      const feeB = this.calculateDualUnitGasUsd(b);
      if (feeA !== feeB) return feeA - feeB;
      if (a.estimatedTimeSeconds !== b.estimatedTimeSeconds) return a.estimatedTimeSeconds - b.estimatedTimeSeconds;
      if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
      return a.id.localeCompare(b.id);
    });

    return [...validRoutes, ...invalidRoutes];
  }
}
