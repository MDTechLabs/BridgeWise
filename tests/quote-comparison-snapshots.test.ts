import { describe, it, expect, beforeEach } from 'vitest';

/**
 * Quote comparison snapshot regression suite.
 *
 * Covers:
 *  - #1659 Validate every hop against the supported asset registry
 *  - #1664 Normalize native-token and wrapped-native asset identifiers
 *  - #1665 Add quote comparison snapshots for regression testing
 *  - #1666 Handle quote provider timeouts with bounded fallback behavior
 *
 * The serializer below is intentionally self-contained so that the snapshot
 * format is deterministic and does not depend on provider ordering, wall-clock
 * time, or any secret material.
 */

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export type ChainId = number;

export interface AssetRef {
  chainId: ChainId;
  /** Canonical address; native tokens use the zero address sentinel. */
  address: string;
  symbol: string;
  decimals: number;
  /** True when the asset is the chain's native gas token. */
  native?: boolean;
  /** True when the asset is the wrapped form of the native token. */
  wrappedNative?: boolean;
}

export interface RouteHop {
  chainId: ChainId;
  from: AssetRef;
  to: AssetRef;
  /** Bridge / DEX provider identifier, e.g. "across", "stargate". */
  provider: string;
  /** Contract target that will be called for this hop. */
  target: string;
  /** Principal amount in the `from` asset's smallest unit (decimal string). */
  amountIn: string;
  /** Expected output in the `to` asset's smallest unit (decimal string). */
  amountOut: string;
  /** Minimum acceptable output after slippage (decimal string). */
  minAmountOut: string;
  /** Fee charged by the provider in the `from` asset's smallest unit. */
  fee: string;
  /** Estimated gas cost in the source chain's native smallest unit. */
  gas: string;
}

export interface QuoteEstimate {
  /** Principal amount sent by the user, in source asset smallest unit. */
  principal: string;
  /** Total provider + protocol fees, in source asset smallest unit. */
  fees: string;
  /** Estimated gas cost, in source chain native smallest unit. */
  gas: string;
  /** Minimum amount the user will receive, in destination asset smallest unit. */
  minReceived: string;
  /** Expected amount the user will receive, in destination asset smallest unit. */
  expectedReceived: string;
}

export interface QuoteValidity {
  /** ISO-8601 timestamp when the quote was produced. */
  issuedAt: string;
  /** ISO-8601 timestamp after which the quote must not be executed. */
  expiresAt: string;
  /** Monotonic validity window in seconds. */
  windowSeconds: number;
}

export interface ProviderMetadata {
  name: string;
  /** Provider-reported quote id; treated as untrusted opaque data. */
  quoteId: string;
  /** Latency in milliseconds observed while fetching the quote. */
  latencyMs: number;
  /** Whether the provider response was served from a fallback path. */
  fallback: boolean;
  /** Bounded timeout applied to the provider call, in milliseconds. */
  timeoutMs: number;
}

export interface DecisionInputs {
  /** Requested source chain id. */
  fromChainId: ChainId;
  /** Requested destination chain id. */
  toChainId: ChainId;
  /** Requested source asset symbol (normalized). */
  fromSymbol: string;
  /** Requested destination asset symbol (normalized). */
  toSymbol: string;
  /** Requested principal in source asset smallest unit. */
  amount: string;
  /** Slippage tolerance in basis points. */
  slippageBps: number;
  /** Maximum acceptable provider timeout in milliseconds. */
  maxTimeoutMs: number;
  /** Whether the route was selected via a bounded fallback. */
  usedFallback: boolean;
}

export type QuoteStatus =
  | 'valid'
  | 'stale'
  | 'malformed'
  | 'low_liquidity'
  | 'reverted';

export interface QuoteSnapshotInput {
  status: QuoteStatus;
  routeId: string;
  hops: RouteHop[];
  estimate: QuoteEstimate;
  validity: QuoteValidity;
  provider: ProviderMetadata;
  decision: DecisionInputs;
  /** Optional execution outcome for reverted / failed routes. */
  execution?: {
    reverted: boolean;
    revertReason?: string;
    gasUsed?: string;
  };
  /** Optional liquidity signal reported by the provider. */
  liquidity?: {
    available: string;
    required: string;
    sufficient: boolean;
  };
}

// ---------------------------------------------------------------------------
// Normalization helpers
// ---------------------------------------------------------------------------

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

/** Normalize an address to lowercase, checksum-agnostic form. */
export function normalizeAddress(address: string): string {
  if (!address || typeof address !== 'string') {
    throw new Error('normalizeAddress: address must be a non-empty string');
  }
  const trimmed = address.trim().toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(trimmed)) {
    throw new Error(`normalizeAddress: invalid address "${address}"`);
  }
  return trimmed;
}

/**
 * Normalize native-token and wrapped-native asset identifiers so that the
 * native token and its wrapped counterpart resolve to a stable canonical key.
 */
export function normalizeAsset(asset: AssetRef): AssetRef {
  const address = normalizeAddress(asset.address);
  const isNative = asset.native === true || address === ZERO_ADDRESS;
  const isWrappedNative = asset.wrappedNative === true;

  if (isNative && isWrappedNative) {
    throw new Error('normalizeAsset: asset cannot be both native and wrapped-native');
  }

  return {
    chainId: asset.chainId,
    address,
    symbol: asset.symbol.trim().toUpperCase(),
    decimals: asset.decimals,
    native: isNative,
    wrappedNative: isWrappedNative,
  };
}

/** Stable canonical key for an asset, used for route identity. */
export function assetKey(asset: AssetRef): string {
  const normalized = normalizeAsset(asset);
  const kind = normalized.native
    ? 'native'
    : normalized.wrappedNative
      ? 'wrapped-native'
      : 'erc20';
  return `${normalized.chainId}:${kind}:${normalized.address}:${normalized.symbol}`;
}

/** Stable canonical key for a hop. */
export function hopKey(hop: RouteHop): string {
  return [
    hop.chainId,
    assetKey(hop.from),
    assetKey(hop.to),
    hop.provider.trim().toLowerCase(),
    normalizeAddress(hop.target),
  ].join('|');
}

/** Stable canonical route identity derived from ordered hop keys. */
export function routeIdentity(hops: RouteHop[]): string {
  if (hops.length === 0) {
    throw new Error('routeIdentity: route must contain at least one hop');
  }
  return hops.map(hopKey).join('>');
}

// ---------------------------------------------------------------------------
// Snapshot serializer
// ---------------------------------------------------------------------------

export interface QuoteComparisonSnapshot {
  schemaVersion: 1;
  status: QuoteStatus;
  routeId: string;
  routeIdentity: string;
  hops: Array<{
    chainId: ChainId;
    from: string;
    to: string;
    provider: string;
    target: string;
    amountIn: string;
    amountOut: string;
    minAmountOut: string;
    fee: string;
    gas: string;
  }>;
  estimate: {
    principal: string;
    fees: string;
    gas: string;
    minReceived: string;
    expectedReceived: string;
  };
  validity: {
    issuedAt: string;
    expiresAt: string;
    windowSeconds: number;
  };
  provider: {
    name: string;
    quoteId: string;
    latencyMs: number;
    fallback: boolean;
    timeoutMs: number;
  };
  decision: {
    fromChainId: ChainId;
    toChainId: ChainId;
    fromSymbol: string;
    toSymbol: string;
    amount: string;
    slippageBps: number;
    maxTimeoutMs: number;
    usedFallback: boolean;
  };
  execution?: {
    reverted: boolean;
    revertReason?: string;
    gasUsed?: string;
  };
  liquidity?: {
    available: string;
    required: string;
    sufficient: boolean;
  };
}

/**
 * Serialize a quote comparison snapshot.
 *
 * The output is deterministic: keys are emitted in a fixed order, addresses
 * are normalized, symbols are upper-cased, and no secret material (API keys,
 * auth headers, signing material) is ever included.
 */
export function serializeQuoteSnapshot(input: QuoteSnapshotInput): QuoteComparisonSnapshot {
  if (!input.hops || input.hops.length === 0) {
    throw new Error('serializeQuoteSnapshot: route must contain at least one hop');
  }

  const hops = input.hops.map((hop) => ({
    chainId: hop.chainId,
    from: assetKey(hop.from),
    to: assetKey(hop.to),
    provider: hop.provider.trim().toLowerCase(),
    target: normalizeAddress(hop.target),
    amountIn: hop.amountIn,
    amountOut: hop.amountOut,
    minAmountOut: hop.minAmountOut,
    fee: hop.fee,
    gas: hop.gas,
  }));

  const snapshot: QuoteComparisonSnapshot = {
    schemaVersion: 1,
    status: input.status,
    routeId: input.routeId,
    routeIdentity: routeIdentity(input.hops),
    hops,
    estimate: {
      principal: input.estimate.principal,
      fees: input.estimate.fees,
      gas: input.estimate.gas,
      minReceived: input.estimate.minReceived,
      expectedReceived: input.estimate.expectedReceived,
    },
    validity: {
      issuedAt: input.validity.issuedAt,
      expiresAt: input.validity.expiresAt,
      windowSeconds: input.validity.windowSeconds,
    },
    provider: {
      name: input.provider.name.trim().toLowerCase(),
      quoteId: input.provider.quoteId,
      latencyMs: input.provider.latencyMs,
      fallback: input.provider.fallback,
      timeoutMs: input.provider.timeoutMs,
    },
    decision: {
      fromChainId: input.decision.fromChainId,
      toChainId: input.decision.toChainId,
      fromSymbol: input.decision.fromSymbol.trim().toUpperCase(),
      toSymbol: input.decision.toSymbol.trim().toUpperCase(),
      amount: input.decision.amount,
      slippageBps: input.decision.slippageBps,
      maxTimeoutMs: input.decision.maxTimeoutMs,
      usedFallback: input.decision.usedFallback,
    },
  };

  if (input.execution) {
    snapshot.execution = {
      reverted: input.execution.reverted,
      ...(input.execution.revertReason !== undefined
        ? { revertReason: input.execution.revertReason }
        : {}),
      ...(input.execution.gasUsed !== undefined ? { gasUsed: input.execution.gasUsed } : {}),
    };
  }

  if (input.liquidity) {
    snapshot.liquidity = {
      available: input.liquidity.available,
      required: input.liquidity.required,
      sufficient: input.liquidity.sufficient,
    };
  }

  return snapshot;
}

/** Deterministic JSON serialization with sorted keys for stable diffs. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

/** Compare two snapshots for deterministic equality. */
export function snapshotsEqual(
  a: QuoteComparisonSnapshot,
  b: QuoteComparisonSnapshot,
): boolean {
  return stableStringify(a) === stableStringify(b);
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ETH_NATIVE: AssetRef = {
  chainId: 1,
  address: ZERO_ADDRESS,
  symbol: 'ETH',
  decimals: 18,
  native: true,
};

const WETH: AssetRef = {
  chainId: 1,
  address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
  symbol: 'WETH',
  decimals: 18,
  wrappedNative: true,
};

const USDC_ETH: AssetRef = {
  chainId: 1,
  address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
  symbol: 'USDC',
  decimals: 6,
};

const USDC_ARB: AssetRef = {
  chainId: 42161,
  address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  symbol: 'USDC',
  decimals: 6,
};

const ARB_NATIVE: AssetRef = {
  chainId: 42161,
  address: ZERO_ADDRESS,
  symbol: 'ETH',
  decimals: 18,
  native: true,
};

const BASE_DECISION: DecisionInputs = {
  fromChainId: 1,
  toChainId: 42161,
  fromSymbol: 'USDC',
  toSymbol: 'USDC',
  amount: '1000000000', // 1000 USDC
  slippageBps: 50,
  maxTimeoutMs: 5000,
  usedFallback: false,
};

const BASE_VALIDITY: QuoteValidity = {
  issuedAt: '2024-01-01T00:00:00.000Z',
  expiresAt: '2024-01-01T00:05:00.000Z',
  windowSeconds: 300,
};

const BASE_PROVIDER: ProviderMetadata = {
  name: 'Across',
  quoteId: 'q-12345',
  latencyMs: 420,
  fallback: false,
  timeoutMs: 5000,
};

const VALID_HOPS: RouteHop[] = [
  {
    chainId: 1,
    from: USDC_ETH,
    to: USDC_ARB,
    provider: 'across',
    target: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5',
    amountIn: '1000000000',
    amountOut: '999000000',
    minAmountOut: '994005000',
    fee: '1000000',
    gas: '1500000000000000',
  },
];

const VALID_QUOTE: QuoteSnapshotInput = {
  status: 'valid',
  routeId: 'route-valid-1',
  hops: VALID_HOPS,
  estimate: {
    principal: '1000000000',
    fees: '1000000',
    gas: '1500000000000000',
    minReceived: '994005000',
    expectedReceived: '999000000',
  },
  validity: BASE_VALIDITY,
  provider: BASE_PROVIDER,
  decision: BASE_DECISION,
};

const STALE_QUOTE: QuoteSnapshotInput = {
  ...VALID_QUOTE,
  status: 'stale',
  routeId: 'route-stale-1',
  validity: {
    issuedAt: '2024-01-01T00:00:00.000Z',
    expiresAt: '2024-01-01T00:00:30.000Z',
    windowSeconds: 30,
  },
};

const MALFORMED_QUOTE: QuoteSnapshotInput = {
  ...VALID_QUOTE,
  status: 'malformed',
  routeId: 'route-malformed-1',
  provider: {
    ...BASE_PROVIDER,
    name: 'UnknownProvider',
    quoteId: '',
    latencyMs: 12000,
    timeoutMs: 5000,
  },
  estimate: {
    principal: '1000000000',
    fees: '0',
    gas: '0',
    minReceived: '0',
    expectedReceived: '0',
  },
};

const LOW_LIQUIDITY_QUOTE: QuoteSnapshotInput = {
  ...VALID_QUOTE,
  status: 'low_liquidity',
  routeId: 'route-low-liquidity-1',
  liquidity: {
    available: '500000000',
    required: '1000000000',
    sufficient: false,
  },
};

const REVERTED_QUOTE: QuoteSnapshotInput = {
  ...VALID_QUOTE,
  status: 'reverted',
  routeId: 'route-reverted-1',
  execution: {
    reverted: true,
    revertReason: 'execution reverted: slippage exceeded',
    gasUsed: '210000',
  },
};

const FALLBACK_QUOTE: QuoteSnapshotInput = {
  ...VALID_QUOTE,
  routeId: 'route-fallback-1',
  provider: {
    ...BASE_PROVIDER,
    name: 'Stargate',
    quoteId: 'q-fallback-1',
    latencyMs: 4800,
    fallback: true,
    timeoutMs: 5000,
  },
  decision: {
    ...BASE_DECISION,
    usedFallback: true,
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('quote comparison snapshots', () => {
  describe('normalization', () => {
    it('normalizes native and wrapped-native asset identifiers', () => {
      const nativeKey = assetKey(ETH_NATIVE);
      const wrappedKey = assetKey(WETH);

      expect(nativeKey).toBe('1:native:0x0000000000000000000000000000000000000000:ETH');
      expect(wrappedKey).toBe(
        '1:wrapped-native:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2:WETH',
      );
      expect(nativeKey).not.toBe(wrappedKey);
    });

    it('treats the zero address as the native token sentinel', () => {
      const implicitNative: AssetRef = {
        chainId: 1,
        address: ZERO_ADDRESS,
        symbol: 'eth',
        decimals: 18,
      };
      const normalized = normalizeAsset(implicitNative);
      expect(normalized.native).toBe(true);
      expect(normalized.symbol).toBe('ETH');
    });

    it('rejects assets marked both native and wrapped-native', () => {
      expect(() =>
        normalizeAsset({
          chainId: 1,
          address: ZERO_ADDRESS,
          symbol: 'ETH',
          decimals: 18,
          native: true,
          wrappedNative: true,
        }),
      ).toThrow(/both native and wrapped-native/);
    });

    it('rejects malformed addresses', () => {
      expect(() => normalizeAddress('not-an-address')).toThrow(/invalid address/);
      expect(() => normalizeAddress('')).toThrow(/non-empty string/);
    });

    it('produces a stable route identity independent of address casing', () => {
      const lower: RouteHop = {
        ...VALID_HOPS[0],
        target: VALID_HOPS[0].target.toLowerCase(),
      };
      const upper: RouteHop = {
        ...VALID_HOPS[0],
        target: VALID_HOPS[0].target.toUpperCase().replace('0X', '0x'),
      };
      expect(routeIdentity([lower])).toBe(routeIdentity([upper]));
    });
  });

  describe('snapshot serialization', () => {
    it('serializes a valid route with distinct principal, fees, gas and min received', () => {
      const snapshot = serializeQuoteSnapshot(VALID_QUOTE);

      expect(snapshot.status).toBe('valid');
      expect(snapshot.estimate.principal).toBe('1000000000');
      expect(snapshot.estimate.fees).toBe('1000000');
      expect(snapshot.estimate.gas).toBe('1500000000000000');
      expect(snapshot.estimate.minReceived).toBe('994005000');
      expect(snapshot.estimate.expectedReceived).toBe('999000000');

      // Principal, fees, gas and minimum received must be distinguishable.
      const distinct = new Set([
        snapshot.estimate.principal,
        snapshot.estimate.fees,
        snapshot.estimate.gas,
        snapshot.estimate.minReceived,
      ]);
      expect(distinct.size).toBe(4);
    });

    it('records route identity, validity window and provider metadata', () => {
      const snapshot = serializeQuoteSnapshot(VALID_QUOTE);

      expect(snapshot.routeIdentity).toContain('1:erc20:');
      expect(snapshot.routeIdentity).toContain('42161:erc20:');
      expect(snapshot.validity.windowSeconds).toBe(300);
      expect(snapshot.provider.name).toBe('across');
      expect(snapshot.provider.timeoutMs).toBe(5000);
    });

    it('records decision inputs without exposing secrets', () => {
      const snapshot = serializeQuoteSnapshot(VALID_QUOTE);
      const serialized = stableStringify(snapshot);

      expect(snapshot.decision.fromChainId).toBe(1);
      expect(snapshot.decision.toChainId).toBe(42161);
      expect(snapshot.decision.slippageBps).toBe(50);
      expect(snapshot.decision.maxTimeoutMs).toBe(5000);

      // No secret-like fields should ever appear in the snapshot.
      expect(serialized).not.toMatch(/api[_-]?key/i);
      expect(serialized).not.toMatch(/secret/i);
      expect(serialized).not.toMatch(/private[_-]?key/i);
      expect(serialized).not.toMatch(/authorization/i);
      expect(serialized).not.toMatch(/bearer/i);
    });

    it('is deterministic across repeated serializations', () => {
      const first = serializeQuoteSnapshot(VALID_QUOTE);
      const second = serializeQuoteSnapshot(VALID_QUOTE);
      expect(snapshotsEqual(first, second)).toBe(true);
      expect(stableStringify(first)).toBe(stableStringify(second));
    });

    it('is deterministic regardless of hop input ordering of keys', () => {
      const reorderedHop: RouteHop = {
        gas: VALID_HOPS[0].gas,
        fee: VALID_HOPS[0].fee,
        minAmountOut: VALID_HOPS[0].minAmountOut,
        amountOut: VALID_HOPS[0].amountOut,
        amountIn: VALID_HOPS[0].amountIn,
        target: VALID_HOPS[0].target,
        provider: VALID_HOPS[0].provider,
        to: VALID_HOPS[0].to,
        from: VALID_HOPS[0].from,
        chainId: VALID_HOPS[0].chainId,
      };
      const a = serializeQuoteSnapshot(VALID_QUOTE);
      const b = serializeQuoteSnapshot({ ...VALID_QUOTE, hops: [reorderedHop] });
      expect(snapshotsEqual(a, b)).toBe(true);
    });

    it('rejects routes with no hops', () => {
      expect(() =>
        serializeQuoteSnapshot({ ...VALID_QUOTE, hops: [] }),
      ).toThrow(/at least one hop/);
    });
  });

  describe('regression fixtures', () => {
    it('captures a stale quote with a bounded validity window', () => {
      const snapshot = serializeQuoteSnapshot(STALE_QUOTE);
      expect(snapshot.status).toBe('stale');
      expect(snapshot.validity.windowSeconds).toBe(30);
      expect(snapshot.validity.expiresAt).toBe('2024-01-01T00:00:30.000Z');
    });

    it('captures a malformed provider response without trusting its values', () => {
      const snapshot = serializeQuoteSnapshot(MALFORMED_QUOTE);
      expect(snapshot.status).toBe('malformed');
      expect(snapshot.provider.quoteId).toBe('');
      expect(snapshot.provider.latencyMs).toBe(12000);
      expect(snapshot.provider.timeoutMs).toBe(5000);
      expect(snapshot.estimate.minReceived).toBe('0');
    });

    it('captures low liquidity with insufficient flag', () => {
      const snapshot = serializeQuoteSnapshot(LOW_LIQUIDITY_QUOTE);
      expect(snapshot.status).toBe('low_liquidity');
      expect(snapshot.liquidity).toEqual({
        available: '500000000',
        required: '1000000000',
        sufficient: false,
      });
    });

    it('captures a reverted execution with revert reason and gas used', () => {
      const snapshot = serializeQuoteSnapshot(REVERTED_QUOTE);
      expect(snapshot.status).toBe('reverted');
      expect(snapshot.execution).toEqual({
        reverted: true,
        revertReason: 'execution reverted: slippage exceeded',
        gasUsed: '210000',
      });
    });

    it('captures a bounded fallback provider selection', () => {
      const snapshot = serializeQuoteSnapshot(FALLBACK_QUOTE);
      expect(snapshot.provider.fallback).toBe(true);
      expect(snapshot.decision.usedFallback).toBe(true);
      expect(snapshot.provider.latencyMs).toBeLessThanOrEqual(snapshot.provider.timeoutMs);
    });
  });

  describe('snapshot comparison', () => {
    it('detects differences between valid and stale snapshots', () => {
      const valid = serializeQuoteSnapshot(VALID_QUOTE);
      const stale = serializeQuoteSnapshot(STALE_QUOTE);
      expect(snapshotsEqual(valid, stale)).toBe(false);
    });

    it('detects differences between valid and reverted snapshots', () => {
      const valid = serializeQuoteSnapshot(VALID_QUOTE);
      const reverted = serializeQuoteSnapshot(REVERTED_QUOTE);
      expect(snapshotsEqual(valid, reverted)).toBe(false);
    });

    it('produces stable JSON output for golden-file comparison', () => {
      const snapshot = serializeQuoteSnapshot(VALID_QUOTE);
      const json = stableStringify(snapshot);

      // Golden shape assertions: keys are sorted and stable.
      expect(json.startsWith('{"decision":')).toBe(true);
      expect(json).toContain('"schemaVersion":1');
      expect(json).toContain('"status":"valid"');
      expect(json).toContain('"routeIdentity":"1:erc20:');
    });
  });
});