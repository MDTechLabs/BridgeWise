/**
 * Strict, zero-dependency chain configuration validator. (Issue #729)
 *
 * Complements the existing configuration utilities in this package with a
 * strict validator that returns descriptive, field-level errors, so a malformed
 * network configuration fails fast at startup instead of causing runtime
 * relayer panics and failed RPC connections during multi-chain sync.
 *
 * It intentionally has no external dependencies (no Zod/Ajv) so it can run in
 * any context without additional install steps.
 */

/** http(s) or ws(s) RPC endpoint. */
const RPC_URL_REGEX = /^(https?|wss?):\/\/[^\s]+$/i;
/** 0x-prefixed, 40 hex character EVM address. */
const EVM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
/** Canonical native-token sentinel identifier (e.g. ETH, MATIC). */
const NATIVE_ASSET_SENTINEL = "native";
/** Canonical wrapped-native asset identifier: `wrapped-native:<0x address>`. */
const WRAPPED_NATIVE_ASSET_REGEX = /^wrapped-native:0x[a-fA-F0-9]{40}$/;
/** Maximum supported ERC-20 decimals. */
const MAX_ASSET_DECIMALS = 36;

export interface SupportedAssetConfig {
  /** Canonical asset identifier: `native`, `wrapped-native:0x...`, or `erc20:0x...`. */
  assetId: string;
  /** Human readable symbol (e.g. ETH, WETH, USDC). */
  symbol: string;
  /** Number of decimals for the asset's smallest unit. */
  decimals: number;
  /** Whether this asset is the chain's native gas token. */
  isNative: boolean;
  /** Whether this asset is the wrapped form of the native token. */
  isWrappedNative: boolean;
}

export interface ChainConfig {
  name: string;
  chainId: number;
  rpcUrl: string;
  bridgeRegistryAddress: string;
  confirmationDepth: number;
  /** Whether routing/execution is permitted on this chain. Defaults to true. */
  supported?: boolean;
  /** Registry of assets supported on this chain. */
  supportedAssets?: SupportedAssetConfig[];
  /** Maximum acceptable route-level price impact, in basis points (0-10000). */
  maxPriceImpactBps?: number;
  /** Maximum age of a quote before it must be revalidated, in milliseconds. */
  quoteTtlMs?: number;
  /** Allowlist of intermediary token addresses permitted in route construction. */
  supportedIntermediaryTokens?: string[];
}

export interface ValidationIssue {
  /** Dot-path to the offending field (e.g. `rpcUrl`, `ethereum.chainId`). */
  path: string;
  message: string;
}

export interface ValidationResult<T> {
  success: boolean;
  data?: T;
  errors: ValidationIssue[];
}

const ALLOWED_KEYS: ReadonlyArray<keyof ChainConfig> = [
  "name",
  "chainId",
  "rpcUrl",
  "bridgeRegistryAddress",
  "confirmationDepth",
  "supported",
  "supportedAssets",
  "maxPriceImpactBps",
  "quoteTtlMs",
  "supportedIntermediaryTokens",
];

const ALLOWED_ASSET_KEYS: ReadonlyArray<keyof SupportedAssetConfig> = [
  "assetId",
  "symbol",
  "decimals",
  "isNative",
  "isWrappedNative",
];

/** Upper bound for basis-point values (100%). */
const MAX_BPS = 10_000;
/** Upper bound for quote TTL (24 hours) to keep validity windows bounded. */
const MAX_QUOTE_TTL_MS = 24 * 60 * 60 * 1000;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a raw asset identifier into its canonical form.
 *
 * - `native` / `NATIVE` / `eth` / `0x000...000` (zero address) -> `native`
 * - `wrapped-native:0x...` / `wrappedNative:0x...` / `weth:0x...` -> `wrapped-native:0x...`
 * - `erc20:0x...` / bare `0x...` address -> `erc20:0x...`
 *
 * Returns `null` when the identifier cannot be normalized.
 */
export function normalizeAssetId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const lower = trimmed.toLowerCase();

  if (
    lower === NATIVE_ASSET_SENTINEL ||
    lower === "eth" ||
    lower === "0x0000000000000000000000000000000000000000"
  ) {
    return NATIVE_ASSET_SENTINEL;
  }

  const wrappedMatch = /^(?:wrapped-native|wrappednative|weth):(0x[a-fA-F0-9]{40})$/.exec(trimmed);
  if (wrappedMatch) {
    return `wrapped-native:${wrappedMatch[1].toLowerCase()}`;
  }

  const erc20Match = /^(?:erc20:)?(0x[a-fA-F0-9]{40})$/.exec(trimmed);
  if (erc20Match) {
    return `erc20:${erc20Match[1].toLowerCase()}`;
  }

  return null;
}

/** Validate a single supported-asset registry entry. */
export function validateSupportedAsset(
  input: unknown,
  pathPrefix = "supportedAssets"
): ValidationResult<SupportedAssetConfig> {
  if (!isObject(input)) {
    return {
      success: false,
      errors: [{ path: pathPrefix, message: "asset entry must be an object" }],
    };
  }

  const errors: ValidationIssue[] = [];
  const { assetId, symbol, decimals, isNative, isWrappedNative } = input;

  const normalized = normalizeAssetId(assetId);
  if (normalized === null) {
    errors.push({
      path: `${pathPrefix}.assetId`,
      message:
        "assetId must be a canonical identifier (native, wrapped-native:0x..., or erc20:0x...)",
    });
  }

  if (typeof symbol !== "string" || symbol.trim().length === 0) {
    errors.push({
      path: `${pathPrefix}.symbol`,
      message: "symbol is required and must be a non-empty string",
    });
  }

  if (
    typeof decimals !== "number" ||
    !Number.isInteger(decimals) ||
    decimals < 0 ||
    decimals > MAX_ASSET_DECIMALS
  ) {
    errors.push({
      path: `${pathPrefix}.decimals`,
      message: `decimals must be an integer between 0 and ${MAX_ASSET_DECIMALS}`,
    });
  }

  if (typeof isNative !== "boolean") {
    errors.push({ path: `${pathPrefix}.isNative`, message: "isNative must be a boolean" });
  }

  if (typeof isWrappedNative !== "boolean") {
    errors.push({
      path: `${pathPrefix}.isWrappedNative`,
      message: "isWrappedNative must be a boolean",
    });
  }

  // Consistency checks between the canonical identifier and the flags.
  if (normalized !== null && typeof isNative === "boolean" && typeof isWrappedNative === "boolean") {
    if (normalized === NATIVE_ASSET_SENTINEL && !isNative) {
      errors.push({
        path: `${pathPrefix}.isNative`,
        message: "native asset entry must set isNative to true",
      });
    }
    if (normalized !== NATIVE_ASSET_SENTINEL && isNative) {
      errors.push({
        path: `${pathPrefix}.isNative`,
        message: "only the native asset may set isNative to true",
      });
    }
    if (normalized.startsWith("wrapped-native:") && !isWrappedNative) {
      errors.push({
        path: `${pathPrefix}.isWrappedNative`,
        message: "wrapped-native asset entry must set isWrappedNative to true",
      });
    }
    if (!normalized.startsWith("wrapped-native:") && isWrappedNative) {
      errors.push({
        path: `${pathPrefix}.isWrappedNative`,
        message: "only wrapped-native assets may set isWrappedNative to true",
      });
    }
    if (isNative && isWrappedNative) {
      errors.push({
        path: `${pathPrefix}.isWrappedNative`,
        message: "an asset cannot be both native and wrapped-native",
      });
    }
  }

  for (const key of Object.keys(input)) {
    if (!ALLOWED_ASSET_KEYS.includes(key as keyof SupportedAssetConfig)) {
      errors.push({ path: `${pathPrefix}.${key}`, message: `unknown field "${key}"` });
    }
  }

  if (errors.length > 0 || normalized === null) {
    return { success: false, errors };
  }

  return {
    success: true,
    data: {
      assetId: normalized,
      symbol: symbol as string,
      decimals: decimals as number,
      isNative: isNative as boolean,
      isWrappedNative: isWrappedNative as boolean,
    },
    errors: [],
  };
}

/** Validate a single chain configuration, returning descriptive field errors. */
export function validateChainConfig(input: unknown): ValidationResult<ChainConfig> {
  if (!isObject(input)) {
    return {
      success: false,
      errors: [{ path: "(root)", message: "chain config must be an object" }],
    };
  }

  const errors: ValidationIssue[] = [];
  const {
    name,
    chainId,
    rpcUrl,
    bridgeRegistryAddress,
    confirmationDepth,
    supported,
    supportedAssets,
    maxPriceImpactBps,
    quoteTtlMs,
    supportedIntermediaryTokens,
  } = input;

  if (typeof name !== "string" || name.trim().length === 0) {
    errors.push({ path: "name", message: "name is required and must be a non-empty string" });
  }

  if (typeof chainId !== "number" || !Number.isInteger(chainId) || chainId <= 0) {
    errors.push({ path: "chainId", message: "chainId must be a positive integer" });
  }

  if (typeof rpcUrl !== "string" || !RPC_URL_REGEX.test(rpcUrl)) {
    errors.push({ path: "rpcUrl", message: "rpcUrl must be a valid http(s) or ws(s) URL" });
  }

  if (typeof bridgeRegistryAddress !== "string" || !EVM_ADDRESS_REGEX.test(bridgeRegistryAddress)) {
    errors.push({
      path: "bridgeRegistryAddress",
      message: "bridgeRegistryAddress must be a 0x-prefixed 40-hex EVM address",
    });
  }

  if (
    typeof confirmationDepth !== "number" ||
    !Number.isInteger(confirmationDepth) ||
    confirmationDepth < 0
  ) {
    errors.push({ path: "confirmationDepth", message: "confirmationDepth must be an integer >= 0" });
  }

  if (supported !== undefined && typeof supported !== "boolean") {
    errors.push({ path: "supported", message: "supported must be a boolean when provided" });
  }

  const normalizedAssets: SupportedAssetConfig[] = [];
  if (supportedAssets !== undefined) {
    if (!Array.isArray(supportedAssets)) {
      errors.push({ path: "supportedAssets", message: "supportedAssets must be an array" });
    } else {
      const seenIds = new Set<string>();
      supportedAssets.forEach((entry, index) => {
        const result = validateSupportedAsset(entry, `supportedAssets[${index}]`);
        if (result.success && result.data) {
          if (seenIds.has(result.data.assetId)) {
            errors.push({
              path: `supportedAssets[${index}].assetId`,
              message: `duplicate assetId "${result.data.assetId}"`,
            });
          } else {
            seenIds.add(result.data.assetId);
            normalizedAssets.push(result.data);
          }
        } else {
          errors.push(...result.errors);
        }
      });
    }
  }

  if (maxPriceImpactBps !== undefined) {
    if (
      typeof maxPriceImpactBps !== "number" ||
      !Number.isInteger(maxPriceImpactBps) ||
      maxPriceImpactBps < 0 ||
      maxPriceImpactBps > MAX_BPS
    ) {
      errors.push({
        path: "maxPriceImpactBps",
        message: `maxPriceImpactBps must be an integer between 0 and ${MAX_BPS}`,
      });
    }
  }

  if (quoteTtlMs !== undefined) {
    if (
      typeof quoteTtlMs !== "number" ||
      !Number.isInteger(quoteTtlMs) ||
      quoteTtlMs <= 0 ||
      quoteTtlMs > MAX_QUOTE_TTL_MS
    ) {
      errors.push({
        path: "quoteTtlMs",
        message: `quoteTtlMs must be an integer between 1 and ${MAX_QUOTE_TTL_MS}`,
      });
    }
  }

  if (supportedIntermediaryTokens !== undefined) {
    if (!Array.isArray(supportedIntermediaryTokens)) {
      errors.push({
        path: "supportedIntermediaryTokens",
        message: "supportedIntermediaryTokens must be an array of EVM addresses",
      });
    } else {
      const seen = new Set<string>();
      supportedIntermediaryTokens.forEach((token, index) => {
        if (typeof token !== "string" || !EVM_ADDRESS_REGEX.test(token)) {
          errors.push({
            path: `supportedIntermediaryTokens[${index}]`,
            message: "supportedIntermediaryTokens entries must be 0x-prefixed 40-hex EVM addresses",
          });
          return;
        }
        const normalized = token.toLowerCase();
        if (seen.has(normalized)) {
          errors.push({
            path: `supportedIntermediaryTokens[${index}]`,
            message: `duplicate intermediary token "${token}"`,
          });
          return;
        }
        seen.add(normalized);
      });
    }
  }

  // Reject unknown keys so a typo (e.g. `rcpUrl`) is surfaced, not silently ignored.
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.includes(key as keyof ChainConfig)) {
      errors.push({ path: key, message: `unknown field "${key}"` });
    }
  }

  if (errors.length > 0) {
    return { success: false, errors };
  }

  const data: ChainConfig = {
    name: name as string,
    chainId: chainId as number,
    rpcUrl: rpcUrl as string,
    bridgeRegistryAddress: bridgeRegistryAddress as string,
    confirmationDepth: confirmationDepth as number,
    supported: supported === undefined ? true : (supported as boolean),
    supportedAssets: normalizedAssets,
  };

  if (maxPriceImpactBps !== undefined) {
    data.maxPriceImpactBps = maxPriceImpactBps as number;
  }
  if (quoteTtlMs !== undefined) {
    data.quoteTtlMs = quoteTtlMs as number;
  }
  if (supportedIntermediaryTokens !== undefined) {
    data.supportedIntermediaryTokens = (supportedIntermediaryTokens as string[]).slice();
  }

  return {
    success: true,
    data,
    errors: [],
  };
}

/**
 * Validate a map of `chainKey -> ChainConfig`. Errors from every chain are
 * aggregated with the chain key prefixed onto each field path.
 */
export function validateChainConfigMap(
  input: Record<string, unknown>
): ValidationResult<Record<string, ChainConfig>> {
  const data: Record<string, ChainConfig> = {};
  const errors: ValidationIssue[] = [];

  for (const [chainKey, value] of Object.entries(input)) {
    const result = validateChainConfig(value);
    if (result.success && result.data) {
      data[chainKey] = result.data;
    } else {
      for (const issue of result.errors) {
        errors.push({ path: `${chainKey}.${issue.path}`, message: issue.message });
      }
    }
  }

  return {
    success: errors.length === 0,
    data: errors.length === 0 ? data : undefined,
    errors,
  };
}

/**
 * Validate a chain configuration map at application startup, throwing a single
 * descriptive error that lists every problem found.
 */
export function assertValidChainConfigMap(
  input: Record<string, unknown>
): Record<string, ChainConfig> {
  const result = validateChainConfigMap(input);
  if (!result.success || !result.data) {
    const details = result.errors.map((e) => `  - ${e.path}: ${e.message}`).join("\n");
    throw new Error(`Invalid chain configuration:\n${details}`);
  }
  return result.data;
}

/**
 * Assert that a chain is enabled for routing/execution and that a given asset
 * identifier is present in its supported asset registry. Returns the canonical
 * asset entry, or throws a descriptive error when unsupported.
 */
export function assertSupportedAsset(
  chain: ChainConfig,
  rawAssetId: unknown
): SupportedAssetConfig {
  if (chain.supported === false) {
    throw new Error(`Chain "${chain.name}" (chainId ${chain.chainId}) is not supported`);
  }

  const normalized = normalizeAssetId(rawAssetId);
  if (normalized === null) {
    throw new Error(`Malformed asset identifier: ${String(rawAssetId)}`);
  }

  const assets = chain.supportedAssets ?? [];
  const match = assets.find((asset) => asset.assetId === normalized);
  if (!match) {
    throw new Error(
      `Asset "${normalized}" is not supported on chain "${chain.name}" (chainId ${chain.chainId})`
    );
  }
  return match;
}

/** Returns true when the chain is enabled and the asset is registered on it. */
export function isSupportedAsset(chain: ChainConfig, rawAssetId: unknown): boolean {
  try {
    assertSupportedAsset(chain, rawAssetId);
    return true;
  } catch {
    return false;
  }
}
