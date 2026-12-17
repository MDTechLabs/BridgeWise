// ─── Types ────────────────────────────────────────────────────────────────────

export interface TokenMetadata {
  /** Token symbol, e.g. "USDC". Stored and looked up in uppercase. */
  symbol: string;
  /** Human-readable name, e.g. "USD Coin". */
  name: string;
  /** Number of decimal places used by the token's smallest unit. */
  decimals: number;
  /** Optional logo image URI. */
  logoURI?: string;
  /** Contract addresses keyed by numeric chain ID. */
  addresses: Record<number, string>;
  /** Optional tags for categorisation, e.g. ["stablecoin", "erc20"]. */
  tags?: string[];
}

export interface HumanAmount {
  /** Whole-number part as a string. */
  whole: string;
  /** Fractional part without trailing zeroes, or "" when the amount is exact. */
  fraction: string;
  /** Formatted string combining both parts, e.g. "1.5" or "42". */
  formatted: string;
}

export interface RegistryStats {
  totalTokens: number;
  totalChainIds: number[];
}

/**
 * Canonical logical asset identifier.
 *
 * Native tokens and their wrapped counterparts on a chain collapse to the same
 * canonical asset (e.g. ETH and WETH on Ethereum both normalise to `ETH`), while
 * the original symbol is preserved so routing can decide whether a wrap/unwrap
 * step is required.
 */
export interface CanonicalAsset {
  /** Canonical (logical) symbol, uppercased. */
  symbol: string;
  /** Chain the asset was resolved on. */
  chainId: number;
  /** Whether the resolved identifier refers to the native (gas) token. */
  isNative: boolean;
  /** Whether the resolved identifier refers to the wrapped-native contract. */
  isWrappedNative: boolean;
  /** Resolved on-chain address (native sentinel for native assets). */
  address: string;
  /** Decimals for the resolved representation. */
  decimals: number;
  /** True when the caller supplied a wrapped identifier for a native asset. */
  requiresUnwrap: boolean;
  /** True when the caller supplied a native identifier for a wrapped asset. */
  requiresWrap: boolean;
}

/** Result of validating a hop against the supported asset registry. */
export interface HopValidationResult {
  valid: boolean;
  /** Canonical asset for the hop's input, when resolvable. */
  from?: CanonicalAsset;
  /** Canonical asset for the hop's output, when resolvable. */
  to?: CanonicalAsset;
  /** Human-readable reasons the hop was rejected. */
  errors: string[];
}

/** Canonical sentinel addresses used to represent native assets. */
export const NATIVE_SENTINELS: readonly string[] = [
  "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
  "0x0000000000000000000000000000000000000000",
  "native",
];

// ─── Errors ───────────────────────────────────────────────────────────────────

export class UnknownTokenError extends Error {
  constructor(symbol: string) {
    super(`Unknown token: "${symbol}"`);
    this.name = "UnknownTokenError";
  }
}

export class TokenRegistrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TokenRegistrationError";
  }
}

export class UnsupportedAssetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedAssetError";
  }
}

export class UnsupportedTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedTokenError";
  }
}

// ─── Registry ─────────────────────────────────────────────────────────────────

/**
 * Central registry for cross-chain token metadata.
 *
 * Keys are always uppercased symbols. All mutating methods validate their input
 * and throw typed errors so callers can handle specific failure modes without
 * parsing message strings.
 */
export class TokenRegistry {
  private readonly tokens: Map<string, TokenMetadata> = new Map();
  /** canonical symbol -> wrapped-native symbol, per chain. */
  private readonly wrappedNative: Map<number, Map<string, string>> = new Map();
  private readonly chainNames: Map<string, number> = new Map();

  // ─── Registration ──────────────────────────────────────────────────────

  /**
   * Register a single token, replacing any existing entry with the same symbol.
   *
   * @throws `TokenRegistrationError` if the symbol is blank, decimals are out
   *   of range, or a chain address is not a non-empty string.
   */
  register(token: TokenMetadata): void {
    this.validateToken(token);
    const key = token.symbol.toUpperCase();
    this.tokens.set(key, { ...token, symbol: key });
  }

  /**
   * Register multiple tokens. All tokens are validated before any are written,
   * so the registry is never left in a partial state on a batch error.
   *
   * @throws `TokenRegistrationError` if any token fails validation.
   */
  registerBatch(tokens: TokenMetadata[]): void {
    for (const token of tokens) this.validateToken(token);
    for (const token of tokens) this.register(token);
  }

  /**
   * Merge `addresses` from `incoming` into an existing token entry.
   * Existing chain entries are overwritten; others are preserved.
   *
   * @throws `UnknownTokenError` if the symbol is not already registered.
   */
  mergeAddresses(symbol: string, addresses: Record<number, string>): void {
    const existing = this.getOrThrow(symbol);
    this.tokens.set(existing.symbol, {
      ...existing,
      addresses: { ...existing.addresses, ...addresses },
    });
  }

  /**
   * Remove a token by symbol.
   * Returns `true` if the token existed, `false` otherwise.
   */
  deregister(symbol: string): boolean {
    const key = symbol.toUpperCase();
    const removed = this.tokens.delete(key);
    if (removed) {
      for (const map of this.wrappedNative.values()) {
        for (const [canonical, wrapped] of map) {
          if (canonical === key || wrapped === key) map.delete(canonical);
        }
      }
    }
    return removed;
  }

  /**
   * Declare that `wrappedSymbol` is the wrapped-native representation of the
   * native asset `nativeSymbol` on `chainId`. Both tokens must already be
   * registered with an address on that chain.
   *
   * @throws `UnknownTokenError` when either token or chain entry is missing.
   */
  registerWrappedNative(
    chainId: number,
    nativeSymbol: string,
    wrappedSymbol: string,
  ): void {
    const native = this.getOrThrow(nativeSymbol);
    const wrapped = this.getOrThrow(wrappedSymbol);
    if (!native.addresses[chainId]) {
      throw new UnknownTokenError(
        `Token "${nativeSymbol}" has no address registered for chain ${chainId}`,
      );
    }
    if (!wrapped.addresses[chainId]) {
      throw new UnknownTokenError(
        `Token "${wrappedSymbol}" has no address registered for chain ${chainId}`,
      );
    }
    let map = this.wrappedNative.get(chainId);
    if (!map) {
      map = new Map();
      this.wrappedNative.set(chainId, map);
    }
    map.set(native.symbol, wrapped.symbol);
  }

  /** Wrapped-native symbol for a native asset on a chain, if declared. */
  getWrappedNativeSymbol(chainId: number, nativeSymbol: string): string | undefined {
    return this.wrappedNative.get(chainId)?.get(nativeSymbol.toUpperCase());
  }

  // ─── Lookup ────────────────────────────────────────────────────────────

  /** Look up by symbol. Returns `undefined` when not found. */
  get(symbol: string): TokenMetadata | undefined {
    return this.tokens.get(symbol.toUpperCase());
  }

  /** Look up by symbol and throw `UnknownTokenError` when not found. */
  getOrThrow(symbol: string): TokenMetadata {
    const token = this.get(symbol);
    if (!token) throw new UnknownTokenError(symbol);
    return token;
  }

  /** Look up by contract address on a specific chain (case-insensitive). */
  getByAddress(chainId: number, address: string): TokenMetadata | undefined {
    const normalised = address.toLowerCase();
    for (const token of this.tokens.values()) {
      const tokenAddress = token.addresses[chainId];
      if (tokenAddress?.toLowerCase() === normalised) return token;
    }
    return undefined;
  }

  /** Get the contract address for a specific chain, or `undefined`. */
  getAddress(symbol: string, chainId: number): string | undefined {
    return this.get(symbol)?.addresses[chainId];
  }

  /** Get the contract address or throw if the token or chain entry is missing. */
  getAddressOrThrow(symbol: string, chainId: number): string {
    const token = this.getOrThrow(symbol);
    const address = token.addresses[chainId];
    if (!address) {
      throw new UnknownTokenError(
        `Token "${symbol}" has no address registered for chain ${chainId}`,
      );
    }
    return address;
  }

  has(symbol: string): boolean {
    return this.tokens.has(symbol.toUpperCase());
  }

  /**
   * Normalise a native-token or wrapped-native identifier into a canonical
   * logical asset for `chainId`.
   *
   * Accepts a symbol, a contract address, or a native sentinel address. Native
   * and wrapped-native identifiers collapse to the same canonical symbol while
   * recording whether a wrap/unwrap step is required.
   *
   * @throws `UnsupportedAssetError` when the identifier cannot be resolved on
   *   the given chain.
   */
  normalizeAsset(chainId: number, identifier: string): CanonicalAsset {
    if (!Number.isInteger(chainId) || chainId <= 0) {
      throw new UnsupportedAssetError(`Invalid chain ID: ${chainId}`);
    }
    const trimmed = identifier?.trim();
    if (!trimmed) {
      throw new UnsupportedAssetError("Asset identifier must be a non-empty string");
    }

    const lower = trimmed.toLowerCase();
    const isSentinel = NATIVE_SENTINELS.includes(lower);

    let token: TokenMetadata | undefined;
    if (isSentinel) {
      token = this.findNativeToken(chainId);
    } else if (/^0x[0-9a-f]{40}$/.test(lower)) {
      token = this.getByAddress(chainId, trimmed);
    } else {
      token = this.get(trimmed);
    }

    if (!token) {
      throw new UnsupportedAssetError(
        `Asset "${identifier}" is not supported on chain ${chainId}`,
      );
    }

    const address = token.addresses[chainId];
    const isNativeToken = token.tags?.includes("native") === true;
    if (!address && !isNativeToken) {
      throw new UnsupportedAssetError(
        `Token "${token.symbol}" has no address registered for chain ${chainId}`,
      );
    }

    const resolvedAddress = address ?? NATIVE_SENTINELS[0];
    const wrappedMap = this.wrappedNative.get(chainId);

    // Wrapped-native identifier -> canonical native asset.
    for (const [canonical, wrapped] of wrappedMap ?? []) {
      if (wrapped === token.symbol) {
        const nativeToken = this.getOrThrow(canonical);
        return {
          symbol: canonical,
          chainId,
          isNative: true,
          isWrappedNative: false,
          address: nativeToken.addresses[chainId] ?? NATIVE_SENTINELS[0],
          decimals: nativeToken.decimals,
          requiresUnwrap: true,
          requiresWrap: false,
        };
      }
    }

    // Native identifier -> canonical native asset (wrap required if caller
    // explicitly asked for the wrapped contract, handled above).
    if (isNativeToken || isSentinel) {
      return {
        symbol: token.symbol,
        chainId,
        isNative: true,
        isWrappedNative: false,
        address: resolvedAddress,
        decimals: token.decimals,
        requiresUnwrap: false,
        requiresWrap: false,
      };
    }

    return {
      symbol: token.symbol,
      chainId,
      isNative: false,
      isWrappedNative: false,
      address: resolvedAddress,
      decimals: token.decimals,
      requiresUnwrap: false,
      requiresWrap: false,
    };
  }

  /**
   * Validate a single route hop against the supported asset registry.
   * Both endpoints must resolve on their respective chains and the canonical
   * assets must be supported for bridging.
   */
  validateHop(
    fromChainId: number,
    fromAsset: string,
    toChainId: number,
    toAsset: string,
  ): HopValidationResult {
    const errors: string[] = [];
    let from: CanonicalAsset | undefined;
    let to: CanonicalAsset | undefined;

    try {
      from = this.normalizeAsset(fromChainId, fromAsset);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
    try {
      to = this.normalizeAsset(toChainId, toAsset);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    if (from && to && from.symbol !== to.symbol) {
      errors.push(
        `Hop asset mismatch: "${from.symbol}" on chain ${fromChainId} cannot ` +
        `bridge to "${to.symbol}" on chain ${toChainId}`,
      );
    }

    return { valid: errors.length === 0, from, to, errors };
  }

  /**
   * Throw `UnsupportedAssetError` unless the hop is valid.
   * Intended for execution preflight.
   */
  assertHopSupported(
    fromChainId: number,
    fromAsset: string,
    toChainId: number,
    toAsset: string,
  ): HopValidationResult {
    const result = this.validateHop(fromChainId, fromAsset, toChainId, toAsset);
    if (!result.valid) {
      throw new UnsupportedAssetError(result.errors.join("; "));
    }
    return result;
  }

  private findNativeToken(chainId: number): TokenMetadata | undefined {
    for (const token of this.tokens.values()) {
      if (token.tags?.includes("native") && (token.addresses[chainId] || true)) {
        return token;
      }
    }
    return undefined;
  }

  /**
   * Resolve a chain identifier (numeric chain ID or chain name) to a numeric
   * chain ID. Chain names are matched case-insensitively against the token's
   * registered chain IDs via the optional `chainNames` map.
   */
  resolveChainId(chain: number | string): number | undefined {
    if (typeof chain === "number") {
      return Number.isInteger(chain) ? chain : undefined;
    }
    const trimmed = chain.trim();
    if (!trimmed) return undefined;
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const normalised = trimmed.toLowerCase();
    return this.chainNames.get(normalised);
  }

  /**
   * Check whether a token (by symbol or contract address) is supported on the
   * given chain (chain ID or chain name). Lookups are case-insensitive.
   */
  isSupportedOnChain(
    token: string,
    chain: number | string,
  ): boolean {
    return this.getSupportedOnChain(token, chain) !== undefined;
  }

  /**
   * Return normalised token metadata when the token is supported on the given
   * chain, or `undefined` when it is not. Accepts either a symbol or a contract
   * address (case-insensitive).
   */
  getSupportedOnChain(
    token: string,
    chain: number | string,
  ): TokenMetadata | undefined {
    const chainId = this.resolveChainId(chain);
    if (chainId === undefined) return undefined;
    const trimmed = token?.trim();
    if (!trimmed) return undefined;

    const bySymbol = this.get(trimmed);
    if (bySymbol) {
      return chainId in bySymbol.addresses ? bySymbol : undefined;
    }

    const byAddress = this.getByAddress(chainId, trimmed);
    return byAddress;
  }

  /**
   * Validate an intermediary token against the supported chain/asset registry.
   * Returns normalised token metadata or throws `UnsupportedTokenError` with a
   * clear message describing why the token cannot be used on the chain.
   */
  validateIntermediaryToken(
    token: string,
    chain: number | string,
  ): TokenMetadata {
    const chainId = this.resolveChainId(chain);
    if (chainId === undefined) {
      throw new UnsupportedTokenError(
        `Unsupported chain "${String(chain)}" for intermediary token "${token}"`,
      );
    }
    const trimmed = token?.trim();
    if (!trimmed) {
      throw new UnsupportedTokenError(
        `Intermediary token must be a non-empty symbol or address`,
      );
    }

    const bySymbol = this.get(trimmed);
    if (bySymbol) {
      if (!(chainId in bySymbol.addresses)) {
        throw new UnsupportedTokenError(
          `Token "${bySymbol.symbol}" is not supported on chain ${chainId}`,
        );
      }
      return bySymbol;
    }

    const byAddress = this.getByAddress(chainId, trimmed);
    if (byAddress) return byAddress;

    throw new UnsupportedTokenError(
      `Unsupported intermediary token "${trimmed}" on chain ${chainId}`,
    );
  }

  /**
   * Register a human-readable chain name (e.g. "ethereum", "polygon") mapped to
   * its numeric chain ID so chain-name lookups can be resolved.
   */
  registerChainName(name: string, chainId: number): void {
    const normalised = name?.trim().toLowerCase();
    if (!normalised) {
      throw new TokenRegistrationError("Chain name must be a non-empty string");
    }
    if (!Number.isInteger(chainId) || chainId <= 0) {
      throw new TokenRegistrationError(
        `Chain ID must be a positive integer, received ${chainId}`,
      );
    }
    this.chainNames.set(normalised, chainId);
  }

  // ─── Filtering ─────────────────────────────────────────────────────────

  /** All registered tokens as an array, in registration order. */
  getAll(): TokenMetadata[] {
    return Array.from(this.tokens.values());
  }

  /** Tokens that have an address on the given chain. */
  getForChain(chainId: number): TokenMetadata[] {
    return this.getAll().filter((t) => chainId in t.addresses);
  }

  /** Tokens whose `tags` array includes every tag in `required`. */
  getByTags(...required: string[]): TokenMetadata[] {
    return this.getAll().filter((t) =>
      required.every((tag) => t.tags?.includes(tag)),
    );
  }

  // ─── Amount formatting ─────────────────────────────────────────────────

  /**
   * Convert a raw (smallest-unit) `bigint` amount to a human-readable form.
   *
   * Returns a structured `HumanAmount` so callers can use the parts
   * independently (e.g. rendering whole and fraction in different font sizes)
   * or take the pre-joined `formatted` string.
   *
   * @throws `UnknownTokenError` when the symbol is not registered.
   * @throws `RangeError` when `rawAmount` is negative.
   */
  toHuman(symbol: string, rawAmount: bigint): HumanAmount {
    if (rawAmount < 0n) {
      throw new RangeError(`rawAmount must be non-negative, received ${rawAmount}`);
    }

    const token = this.getOrThrow(symbol);
    const divisor = 10n ** BigInt(token.decimals);
    const whole = (rawAmount / divisor).toString();
    const remainder = rawAmount % divisor;

    if (remainder === 0n) {
      return { whole, fraction: "", formatted: whole };
    }

    const fraction = remainder
      .toString()
      .padStart(token.decimals, "0")
      .replace(/0+$/, "");

    return { whole, fraction, formatted: `${whole}.${fraction}` };
  }

  /**
   * Convert a human-readable amount string back to a raw `bigint`.
   *
   * Accepts strings like `"1"`, `"1.5"`, `"0.000001"`.
   *
   * @throws `UnknownTokenError` when the symbol is not registered.
   * @throws `RangeError`        when the string is not a valid decimal number
   *   or has more decimal places than the token supports.
   */
  toRaw(symbol: string, humanAmount: string): bigint {
    const token = this.getOrThrow(symbol);

    if (!/^\d+(\.\d+)?$/.test(humanAmount)) {
      throw new RangeError(
        `Invalid amount "${humanAmount}" — expected a non-negative decimal string`,
      );
    }

    const [wholePart, fracPart = ""] = humanAmount.split(".");

    if (fracPart.length > token.decimals) {
      throw new RangeError(
        `Amount "${humanAmount}" has ${fracPart.length} decimal places but ` +
        `${symbol} only supports ${token.decimals}`,
      );
    }

    const paddedFrac = fracPart.padEnd(token.decimals, "0");
    return BigInt(wholePart) * 10n ** BigInt(token.decimals) + BigInt(paddedFrac);
  }

  // ─── Introspection ─────────────────────────────────────────────────────

  get size(): number {
    return this.tokens.size;
  }

  /** Summary statistics about the registry's current contents. */
  stats(): RegistryStats {
    const chainIdSet = new Set<number>();
    for (const token of this.tokens.values()) {
      for (const id of Object.keys(token.addresses)) {
        chainIdSet.add(Number(id));
      }
    }
    return {
      totalTokens: this.tokens.size,
      totalChainIds: [...chainIdSet].sort((a, b) => a - b),
    };
  }

  // ─── Private validation ────────────────────────────────────────────────

  private validateToken(token: TokenMetadata): void {
    if (!token.symbol?.trim()) {
      throw new TokenRegistrationError("Token symbol must be a non-empty string");
    }
    if (!token.name?.trim()) {
      throw new TokenRegistrationError(
        `Token "${token.symbol}": name must be a non-empty string`,
      );
    }
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 77) {
      throw new TokenRegistrationError(
        `Token "${token.symbol}": decimals must be an integer between 0 and 77, ` +
        `received ${token.decimals}`,
      );
    }
    for (const [chainId, address] of Object.entries(token.addresses)) {
      if (!address?.trim()) {
        throw new TokenRegistrationError(
          `Token "${token.symbol}": address for chain ${chainId} must be a non-empty string`,
        );
      }
    }
  }
}

// ─── Default registry ─────────────────────────────────────────────────────────

/** Pre-loaded registry with common cross-chain tokens. Import and extend as needed. */
export const defaultTokenRegistry = new TokenRegistry();

defaultTokenRegistry.registerChainName("ethereum", 1);
defaultTokenRegistry.registerChainName("polygon", 137);
defaultTokenRegistry.registerChainName("bnb", 56);
defaultTokenRegistry.registerChainName("bsc", 56);

defaultTokenRegistry.registerBatch([
  {
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
    logoURI: "https://assets.coingecko.com/coins/images/6319/small/USD_Coin_icon.png",
    tags: ["stablecoin", "erc20"],
    addresses: {
      1:   "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", // Ethereum
      137: "0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174", // Polygon
      56:  "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", // BNB Chain
    },
  },
  {
    symbol: "USDT",
    name: "Tether USD",
    decimals: 6,
    logoURI: "https://assets.coingecko.com/coins/images/325/small/Tether.png",
    tags: ["stablecoin", "erc20"],
    addresses: {
      1:   "0xdAC17F958D2ee523a2206206994597C13D831ec7", // Ethereum
      137: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", // Polygon
    },
  },
  {
    symbol: "ETH",
    name: "Ether",
    decimals: 18,
    tags: ["native"],
    addresses: {
      1: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", // canonical native placeholder
    },
  },
  {
    symbol: "WETH",
    name: "Wrapped Ether",
    decimals: 18,
    tags: ["wrapped-native", "erc20"],
    addresses: {
      1: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", // Ethereum
    },
  },
  {
    symbol: "XLM",
    name: "Stellar Lumens",
    decimals: 7,
    tags: ["native"],
    addresses: {},
  },
]);

defaultTokenRegistry.registerWrappedNative(1, "ETH", "WETH");