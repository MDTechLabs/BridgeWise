/**
 * Production readiness gate for chain halt and restart scenarios (#1522).
 *
 * Trust model: every security-critical value (chain ids, halt semantics,
 * restart epochs, confirmation depth, bounds, observers and operators) is
 * checked in and versioned in the reviewed plan. RPC/health feeds are treated
 * only as untrusted observations that are compared against that plan; a
 * missing, malformed, stale or contradictory observation always fails closed.
 * Nothing here reads a network, signs a transaction, or uses production keys.
 */

export const READINESS_SCHEMA_VERSION = 1;
export const READINESS_PARAMETER_SET = 'readiness/1.0.0';
export const READINESS_DIGEST_DOMAIN = 'bridgewise-chain-readiness-v1';
export const MAX_READINESS_CHAINS = 8;
export const MAX_READINESS_OBSERVERS = 32;
export const MAX_READINESS_OBSERVATIONS = 4096;
export const MAX_IN_FLIGHT_MESSAGES = 100_000;
export const MAX_SUPPORTED_ASSETS_PER_CHAIN = 64;
export const MAX_PROVIDER_TIMEOUT_MS = 30_000;
export const MIN_PROVIDER_TIMEOUT_MS = 100;
export const MAX_PROVIDER_FALLBACKS = 3;

/**
 * Canonical asset identifier kinds. Native tokens and their wrapped-native
 * counterparts are distinct registry entries but share a canonical symbol so
 * that route hops can be normalized and compared without ambiguity.
 */
export type AssetKind = 'native' | 'wrapped-native' | 'token';

export interface SupportedAssetEntry {
  /** Canonical asset id, e.g. `evm:1:native`, `evm:1:0xabc...`. */
  readonly assetId: string;
  readonly chainId: string;
  readonly kind: AssetKind;
  /** Canonical uppercase symbol used for normalization (e.g. `ETH`, `WETH`). */
  readonly symbol: string;
  readonly decimals: number;
  /** For wrapped-native entries, the canonical native asset id it wraps. */
  readonly wrappedNativeOf?: string;
}

export interface ProviderTimeoutPolicy {
  /** Hard upper bound for a single provider quote request, in milliseconds. */
  readonly timeoutMs: number;
  /** Maximum number of fallback providers that may be consulted. */
  readonly maxFallbacks: number;
  /** Whether a timed-out provider may be retried once. */
  readonly allowRetry: boolean;
}

export const READINESS_INVARIANTS = [
  'R-1',
  'R-2',
  'R-3',
  'R-4',
  'R-5',
  'R-6',
  'R-7',
  'R-8',
] as const;
export type ReadinessInvariantId = (typeof READINESS_INVARIANTS)[number];

export type ChainLifecycle = 'active' | 'paused' | 'halted' | 'restarting';

export interface ChainReadinessProfile {
  readonly chainId: string;
  readonly parameterSetVersion: string;
  /** Number of independent observers that must agree before a chain is ready. */
  readonly minObservers: number;
  /** Confirmations required beneath the observed head before a block is pinned. */
  readonly minConfirmations: number;
  /** Observers may not report a head older than this many blocks. */
  readonly maxHeadLagBlocks: number;
  /** Upper bound for unacknowledged cross-chain messages after a restart. */
  readonly maxInFlightMessages: number;
  /** Explicit, reviewed halt/restart epoch; never inferred from a feed. */
  readonly restartEpoch: number;
}

export interface ReadinessPlan {
  readonly schemaVersion: number;
  readonly parameterSetVersion: string;
  readonly releaseId: string;
  readonly chains: readonly ChainReadinessProfile[];
  readonly observers: readonly string[];
  readonly operators: readonly string[];
  /** Supported asset registry; every route hop must resolve against it. */
  readonly supportedAssets: readonly SupportedAssetEntry[];
  /** Bounded provider timeout/fallback policy for quote providers. */
  readonly providerTimeout: ProviderTimeoutPolicy;
}

export interface ReadinessObservation {
  readonly observerId: string;
  readonly chainId: string;
  readonly epoch: number;
  readonly headBlock: number;
  /** Block all reads are pinned to; must be minConfirmations behind head. */
  readonly pinnedBlock: number;
  readonly halted: boolean;
  readonly inFlightMessages: number;
  readonly observedAt: number;
}

export interface ReadinessCheck {
  readonly id: string;
  readonly status: 'passed' | 'failed';
  readonly detail: string;
}

export interface ChainReadinessReport {
  readonly chainId: string;
  readonly lifecycle: ChainLifecycle;
  readonly restartEpoch: number;
  readonly ready: boolean;
  readonly checks: readonly ReadinessCheck[];
  /** Canonical asset ids registered for this chain. */
  readonly supportedAssetIds: readonly string[];
}

export interface ReadinessReport {
  readonly evaluatedAt: number;
  readonly releaseId: string;
  readonly ready: boolean;
  readonly chains: readonly ChainReadinessReport[];
}

export class ReadinessError extends Error {
  constructor(
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ReadinessError';
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function assertId(value: unknown, field: string, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ReadinessError('invalid-plan', `invalid ${field}`);
  }
  return value;
}

function assertBound(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > max
  ) {
    throw new ReadinessError('invalid-plan', `invalid ${field}`);
  }
  return value as number;
}

export function validateReadinessPlan(value: unknown): ReadinessPlan {
  if (!isObject(value))
    throw new ReadinessError('invalid-plan', 'plan must be an object');
  if (value.schemaVersion !== READINESS_SCHEMA_VERSION) {
    throw new ReadinessError('unsupported-schema');
  }
  if (value.parameterSetVersion !== READINESS_PARAMETER_SET) {
    throw new ReadinessError('unsupported-parameter-set');
  }
  assertId(value.releaseId, 'releaseId', /^rel-[a-z0-9][a-z0-9-]{2,39}$/);
  if (
    !Array.isArray(value.chains) ||
    value.chains.length === 0 ||
    value.chains.length > MAX_READINESS_CHAINS
  ) {
    throw new ReadinessError('invalid-chains');
  }
  const chainIds = new Set<string>();
  const chains = value.chains.map((raw, index) => {
    if (!isObject(raw))
      throw new ReadinessError('invalid-chains', `chains[${index}]`);
    const chainId = assertId(
      raw.chainId,
      `chains[${index}].chainId`,
      /^(evm:[1-9][0-9]*|soroban:[a-z0-9-]+)$/,
    );
    if (chainIds.has(chainId)) throw new ReadinessError('duplicate-chain');
    chainIds.add(chainId);
    if (raw.parameterSetVersion !== READINESS_PARAMETER_SET) {
      throw new ReadinessError('unsupported-parameter-set');
    }
    const minObservers = assertBound(
      raw.minObservers,
      'minObservers',
      1,
      MAX_READINESS_OBSERVERS,
    );
    const minConfirmations = assertBound(
      raw.minConfirmations,
      'minConfirmations',
      1,
      10_000,
    );
    const maxHeadLagBlocks = assertBound(
      raw.maxHeadLagBlocks,
      'maxHeadLagBlocks',
      0,
      10_000,
    );
    const maxInFlightMessages = assertBound(
      raw.maxInFlightMessages,
      'maxInFlightMessages',
      0,
      MAX_IN_FLIGHT_MESSAGES,
    );
    const restartEpoch = assertBound(
      raw.restartEpoch,
      'restartEpoch',
      0,
      Number.MAX_SAFE_INTEGER,
    );
    return {
      chainId,
      parameterSetVersion: READINESS_PARAMETER_SET,
      minObservers,
      minConfirmations,
      maxHeadLagBlocks,
      maxInFlightMessages,
      restartEpoch,
    } satisfies ChainReadinessProfile;
  });

  const observers = assertIdList(
    value.observers,
    'observers',
    MAX_READINESS_OBSERVERS,
  );
  const operators = assertIdList(
    value.operators,
    'operators',
    MAX_READINESS_OBSERVERS,
  );
  for (const chain of chains) {
    if (chain.minObservers > observers.length) {
      throw new ReadinessError(
        'invalid-plan',
        'minObservers exceeds observer set',
      );
    }
  }
  const supportedAssets = validateSupportedAssets(value.supportedAssets, chainIds);
  const providerTimeout = validateProviderTimeoutPolicy(value.providerTimeout);
  return {
    schemaVersion: READINESS_SCHEMA_VERSION,
    parameterSetVersion: READINESS_PARAMETER_SET,
    releaseId: value.releaseId as string,
    chains,
    observers,
    operators,
    supportedAssets,
    providerTimeout,
  };
}

const ASSET_ID_PATTERN =
  /^(evm:[1-9][0-9]*:(native|0x[0-9a-f]{40})|soroban:[a-z0-9-]+:(native|[A-Z0-9]{1,12}))$/;
const SYMBOL_PATTERN = /^[A-Z][A-Z0-9]{0,11}$/;

function validateSupportedAssets(
  value: unknown,
  chainIds: ReadonlySet<string>,
): SupportedAssetEntry[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ReadinessError('invalid-assets', 'supportedAssets required');
  }
  const seen = new Set<string>();
  const perChain = new Map<string, number>();
  const entries = value.map((raw, index) => {
    if (!isObject(raw))
      throw new ReadinessError('invalid-assets', `supportedAssets[${index}]`);
    const assetId = assertId(
      raw.assetId,
      `supportedAssets[${index}].assetId`,
      ASSET_ID_PATTERN,
    );
    if (seen.has(assetId)) throw new ReadinessError('duplicate-asset');
    seen.add(assetId);
    const chainId = assertId(
      raw.chainId,
      `supportedAssets[${index}].chainId`,
      /^(evm:[1-9][0-9]*|soroban:[a-z0-9-]+)$/,
    );
    if (!chainIds.has(chainId)) {
      throw new ReadinessError('unsupported-chain', `asset ${assetId}`);
    }
    if (!assetId.startsWith(`${chainId}:`)) {
      throw new ReadinessError('invalid-assets', `asset ${assetId} chain mismatch`);
    }
    const count = (perChain.get(chainId) ?? 0) + 1;
    if (count > MAX_SUPPORTED_ASSETS_PER_CHAIN) {
      throw new ReadinessError('invalid-assets', 'too many assets for chain');
    }
    perChain.set(chainId, count);
    const kind = raw.kind;
    if (kind !== 'native' && kind !== 'wrapped-native' && kind !== 'token') {
      throw new ReadinessError('invalid-assets', `asset ${assetId} kind`);
    }
    const symbol = assertId(
      raw.symbol,
      `supportedAssets[${index}].symbol`,
      SYMBOL_PATTERN,
    );
    const decimals = assertBound(
      raw.decimals,
      `supportedAssets[${index}].decimals`,
      0,
      36,
    );
    const isNativeId = assetId.endsWith(':native');
    if (kind === 'native' && !isNativeId) {
      throw new ReadinessError('invalid-assets', `native asset ${assetId}`);
    }
    if (kind === 'wrapped-native' && isNativeId) {
      throw new ReadinessError('invalid-assets', `wrapped-native ${assetId}`);
    }
    let wrappedNativeOf: string | undefined;
    if (kind === 'wrapped-native') {
      wrappedNativeOf = assertId(
        raw.wrappedNativeOf,
        `supportedAssets[${index}].wrappedNativeOf`,
        ASSET_ID_PATTERN,
      );
      if (!wrappedNativeOf.startsWith(`${chainId}:`) || !wrappedNativeOf.endsWith(':native')) {
        throw new ReadinessError('invalid-assets', `wrapped-native ${assetId} parent`);
      }
    } else if (raw.wrappedNativeOf !== undefined) {
      throw new ReadinessError('invalid-assets', `unexpected wrappedNativeOf on ${assetId}`);
    }
    return {
      assetId,
      chainId,
      kind,
      symbol,
      decimals,
      ...(wrappedNativeOf ? { wrappedNativeOf } : {}),
    } satisfies SupportedAssetEntry;
  });
  // Every wrapped-native entry must reference a registered native asset.
  for (const entry of entries) {
    if (entry.kind === 'wrapped-native' && !seen.has(entry.wrappedNativeOf!)) {
      throw new ReadinessError(
        'invalid-assets',
        `wrapped-native ${entry.assetId} references unregistered native asset`,
      );
    }
  }
  return entries;
}

function validateProviderTimeoutPolicy(value: unknown): ProviderTimeoutPolicy {
  if (!isObject(value)) {
    throw new ReadinessError('invalid-plan', 'providerTimeout required');
  }
  const timeoutMs = assertBound(
    value.timeoutMs,
    'providerTimeout.timeoutMs',
    MIN_PROVIDER_TIMEOUT_MS,
    MAX_PROVIDER_TIMEOUT_MS,
  );
  const maxFallbacks = assertBound(
    value.maxFallbacks,
    'providerTimeout.maxFallbacks',
    0,
    MAX_PROVIDER_FALLBACKS,
  );
  if (typeof value.allowRetry !== 'boolean') {
    throw new ReadinessError('invalid-plan', 'providerTimeout.allowRetry');
  }
  return { timeoutMs, maxFallbacks, allowRetry: value.allowRetry };
}

function assertIdList(value: unknown, field: string, max: number): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) {
    throw new ReadinessError('invalid-plan', `invalid ${field}`);
  }
  const list = value.map((item, index) =>
    assertId(item, `${field}[${index}]`, /^[a-z0-9][a-z0-9-]{2,63}$/),
  );
  if (new Set(list).size !== list.length) {
    throw new ReadinessError('invalid-plan', `${field} must be unique`);
  }
  return list;
}

function validateObservation(value: unknown): ReadinessObservation {
  try {
    return parseObservation(value);
  } catch (error) {
    throw new ReadinessError('invalid-observation', (error as Error).message);
  }
}

function parseObservation(value: unknown): ReadinessObservation {
  if (!isObject(value)) throw new ReadinessError('invalid-observation');
  const observerId = assertId(
    value.observerId,
    'observerId',
    /^[a-z0-9][a-z0-9-]{2,63}$/,
  );
  const chainId = assertId(
    value.chainId,
    'chainId',
    /^(evm:[1-9][0-9]*|soroban:[a-z0-9-]+)$/,
  );
  const epoch = assertBound(value.epoch, 'epoch', 0, Number.MAX_SAFE_INTEGER);
  const headBlock = assertBound(
    value.headBlock,
    'headBlock',
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const pinnedBlock = assertBound(
    value.pinnedBlock,
    'pinnedBlock',
    0,
    Number.MAX_SAFE_INTEGER,
  );
  const inFlightMessages = assertBound(
    value.inFlightMessages,
    'inFlightMessages',
    0,
    MAX_IN_FLIGHT_MESSAGES,
  );
  const observedAt = assertBound(
    value.observedAt,
    'observedAt',
    0,
    Number.MAX_SAFE_INTEGER,
  );
  if (typeof value.halted !== 'boolean')
    throw new ReadinessError('invalid-observation', 'halted');
  return {
    observerId,
    chainId,
    epoch,
    headBlock,
    pinnedBlock,
    halted: value.halted,
    inFlightMessages,
    observedAt,
  };
}

export class ProductionReadinessGate {
  private readonly plan: ReadinessPlan;
  private readonly observers: Set<string>;
  private readonly operators: Set<string>;
  private readonly profiles = new Map<string, ChainReadinessProfile>();
  private readonly lifecycles = new Map<string, ChainLifecycle>();
  private readonly epochs = new Map<string, number>();
  private readonly accepted = new Map<string, ReadinessObservation>();
  private readonly seen = new Set<string>();
  private readonly assets = new Map<string, SupportedAssetEntry>();
  private readonly assetsByChain = new Map<string, SupportedAssetEntry[]>();
  private currentTime: number;

  constructor(planInput: unknown, options: { now?: number } = {}) {
    this.plan = validateReadinessPlan(planInput);
    this.observers = new Set(this.plan.observers);
    this.operators = new Set(this.plan.operators);
    for (const profile of this.plan.chains) {
      this.profiles.set(profile.chainId, profile);
      this.lifecycles.set(profile.chainId, 'active');
      this.epochs.set(profile.chainId, profile.restartEpoch);
    }
    for (const asset of this.plan.supportedAssets) {
      this.assets.set(asset.assetId, asset);
      const list = this.assetsByChain.get(asset.chainId) ?? [];
      list.push(asset);
      this.assetsByChain.set(asset.chainId, list);
    }
    const now = options.now ?? 0;
    if (!Number.isSafeInteger(now) || now < 0)
      throw new ReadinessError('invalid-time');
    this.currentTime = now;
  }

  setNow(value: number): void {
    if (!Number.isSafeInteger(value) || value < this.currentTime) {
      throw new ReadinessError('clock-must-not-go-backwards');
    }
    this.currentTime = value;
  }

  get now(): number {
    return this.currentTime;
  }

  /** Records an untrusted observation. Duplicate/replayed keys are rejected. */
  submit(observerId: string, input: unknown): void {
    if (!this.observers.has(observerId))
      throw new ReadinessError('unauthorized-observer');
    const observation = validateObservation(input);
    if (observation.observerId !== observerId)
      throw new ReadinessError('observer-mismatch');
    const profile = this.profiles.get(observation.chainId);
    if (!profile) throw new ReadinessError('unsupported-chain');
    const key = this.observationKey(observation);
    if (
      this.seen.has(key) ||
      this.accepted.size >= MAX_READINESS_OBSERVATIONS
    ) {
      throw new ReadinessError('replay-or-bound');
    }
    this.seen.add(key);
    this.accepted.set(key, observation);
  }

  /**
   * Resolves a raw asset identifier (native or wrapped-native) to its canonical
   * registry entry. Unknown or malformed identifiers fail closed.
   */
  resolveAsset(chainId: string, assetId: string): SupportedAssetEntry {
    this.assertChain(chainId);
    const entry = this.assets.get(assetId);
    if (!entry || entry.chainId !== chainId) {
      throw new ReadinessError('unsupported-asset', `${chainId}:${assetId}`);
    }
    return entry;
  }

  /**
   * Normalizes a native/wrapped-native pair for a chain. Returns the canonical
   * native asset id and, when registered, the wrapped-native asset id.
   */
  normalizeNativePair(chainId: string): {
    native: SupportedAssetEntry;
    wrappedNative?: SupportedAssetEntry;
  } {
    this.assertChain(chainId);
    const chainAssets = this.assetsByChain.get(chainId) ?? [];
    const native = chainAssets.find((a) => a.kind === 'native');
    if (!native) {
      throw new ReadinessError('unsupported-asset', `no native asset for ${chainId}`);
    }
    const wrappedNative = chainAssets.find(
      (a) => a.kind === 'wrapped-native' && a.wrappedNativeOf === native.assetId,
    );
    return wrappedNative ? { native, wrappedNative } : { native };
  }

  /**
   * Validates every hop of a route against the supported asset registry.
   * Returns the canonicalized hop list or throws on any unsupported asset.
   */
  validateRouteHops(
    hops: readonly { chainId: string; fromAssetId: string; toAssetId: string }[],
  ): { chainId: string; from: SupportedAssetEntry; to: SupportedAssetEntry }[] {
    if (!Array.isArray(hops) || hops.length === 0) {
      throw new ReadinessError('invalid-route', 'route must have at least one hop');
    }
    return hops.map((hop, index) => {
      if (!isObject(hop)) {
        throw new ReadinessError('invalid-route', `hop[${index}]`);
      }
      const chainId = assertId(
        hop.chainId,
        `hop[${index}].chainId`,
        /^(evm:[1-9][0-9]*|soroban:[a-z0-9-]+)$/,
      );
      const from = this.resolveAsset(chainId, hop.fromAssetId);
      const to = this.resolveAsset(chainId, hop.toAssetId);
      return { chainId, from, to };
    });
  }

  /** Returns the bounded provider timeout policy for quote providers. */
  get providerTimeoutPolicy(): ProviderTimeoutPolicy {
    return this.plan.providerTimeout;
  }

  /**
   * Executes a provider call under the bounded timeout policy. A provider that
   * exceeds the timeout is aborted; fallbacks are bounded and never silently
   * select an unvalidated route.
   */
  async withProviderTimeout<T>(
    provider: (signal: AbortSignal) => Promise<T>,
    options: { fallbacks?: readonly ((signal: AbortSignal) => Promise<T>)[] } = {},
  ): Promise<T> {
    const policy = this.plan.providerTimeout;
    const fallbacks = options.fallbacks ?? [];
    if (fallbacks.length > policy.maxFallbacks) {
      throw new ReadinessError('too-many-fallbacks');
    }
    const attempts = [provider, ...fallbacks];
    let lastError: unknown;
    for (let i = 0; i < attempts.length; i++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), policy.timeoutMs);
      try {
        return await attempts[i](controller.signal);
      } catch (error) {
        lastError = error;
        if (controller.signal.aborted) {
          throw new ReadinessError('provider-timeout');
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throw new ReadinessError(
      'provider-failed',
      lastError instanceof Error ? lastError.message : 'all providers failed',
    );
  }

  /** Emergency halt: only an authorized operator may move a chain to halted. */
  halt(operator: string, chainId: string): void {
    this.assertOperator(operator);
    this.assertChain(chainId);
    this.lifecycles.set(chainId, 'halted');
  }

  /**
   * Authorized restart: clears a halt/pause only when a quorum of distinct
   * observers agrees on the same pinned, unhalted, bounded state. The epoch is
   * strictly monotonic and invalidates all older observations.
   */
  restart(operator: string, chainId: string, nextEpoch: number): void {
    this.assertOperator(operator);
    this.assertChain(chainId);
    const profile = this.profiles.get(chainId);
    if (
      !Number.isSafeInteger(nextEpoch) ||
      nextEpoch <= this.epochs.get(chainId)
    ) {
      throw new ReadinessError('epoch-must-advance');
    }
    const current = this.currentTime;
    const fresh = this.observationsFor(chainId).filter(
      (obs) =>
        obs.epoch === this.epochs.get(chainId) &&
        current - obs.observedAt <= profile.maxHeadLagBlocks * 1000 &&
        !obs.halted &&
        obs.inFlightMessages <= profile.maxInFlightMessages &&
        obs.headBlock - obs.pinnedBlock >= profile.minConfirmations,
    );
    if (
      new Set(fresh.map((obs) => obs.observerId)).size < profile.minObservers
    ) {
      throw new ReadinessError('restart-quorum-not-met');
    }
    this.lifecycles.set(chainId, 'restarting');
    this.epochs.set(chainId, nextEpoch);
    this.lifecycles.set(chainId, 'active');
  }

  evaluate(): ReadinessReport {
    const chains = this.plan.chains.map((profile) =>
      this.evaluateChain(profile),
    );
    return {
      evaluatedAt: this.currentTime,
      releaseId: this.plan.releaseId,
      ready: chains.every((chain) => chain.ready),
      chains,
    };
  }

  private evaluateChain(profile: ChainReadinessProfile): ChainReadinessReport {
    const checks: ReadinessCheck[] = [];
    const add = (id: string, passed: boolean, detail: string): void =>
      checks.push({ id, status: passed ? 'passed' : 'failed', detail });
    const lifecycle = this.lifecycles.get(profile.chainId);
    const epoch = this.epochs.get(profile.chainId);
    const observations = this.observationsFor(profile.chainId);

    add(
      'lifecycle',
      lifecycle === 'active',
      lifecycle === 'active'
        ? `Chain ${profile.chainId} is active`
        : `Chain ${profile.chainId} is ${lifecycle}; readiness is blocked`,
    );

    const matching = observations.filter((obs) => obs.epoch === epoch);
    const observers = new Set(matching.map((obs) => obs.observerId));
    add(
      'observer-quorum',
      observers.size >= profile.minObservers,
      `${observers.size} of ${profile.minObservers} required observers reported the current epoch`,
    );

    const unhalted = matching.filter((obs) => !obs.halted);
    add(
      'chain-not-halted',
      matching.length > 0 && unhalted.length === matching.length,
      unhalted.length === matching.length && matching.length > 0
        ? 'No observer reports a chain halt'
        : 'One or more observers report a halted chain',
    );

    const reorgSafe = matching.every(
      (obs) => obs.headBlock - obs.pinnedBlock >= profile.minConfirmations,
    );
    add(
      'reorg-depth',
      matching.length > 0 && reorgSafe,
      reorgSafe && matching.length > 0
        ? 'All observations are pinned beneath the confirmation depth'
        : 'An observation is pinned too close to the chain head',
    );

    const fresh = matching.every(
      (obs) =>
        this.currentTime - obs.observedAt <= profile.maxHeadLagBlocks * 1000,
    );
    add(
      'freshness',
      matching.length > 0 && fresh,
      fresh && matching.length > 0
        ? 'All observations are within the freshness bound'
        : 'An observation is stale',
    );

    const pinnedBlocks = new Set(matching.map((obs) => obs.pinnedBlock));
    add(
      'consistent-pin',
      pinnedBlocks.size <= 1,
      pinnedBlocks.size <= 1
        ? 'Observers agree on a single pinned block'
        : 'Observers disagree on the pinned block',
    );

    const bounded = matching.every(
      (obs) => obs.inFlightMessages <= profile.maxInFlightMessages,
    );
    add(
      'in-flight-bound',
      matching.length > 0 && bounded,
      bounded && matching.length > 0
        ? 'In-flight messages are within the reviewed bound'
        : 'In-flight messages exceed the reviewed bound',
    );

    const chainAssets = this.assetsByChain.get(profile.chainId) ?? [];
    add(
      'supported-assets',
      chainAssets.length > 0,
      chainAssets.length > 0
        ? `${chainAssets.length} supported asset(s) registered for ${profile.chainId}`
        : `No supported assets registered for ${profile.chainId}`,
    );

    return {
      chainId: profile.chainId,
      lifecycle,
      restartEpoch: epoch,
      ready: checks.every((check) => check.status === 'passed'),
      checks,
      supportedAssetIds: chainAssets.map((a) => a.assetId),
    };
  }

  /** Reports currently unsafe gating conditions for monitoring and audits. */
  invariantViolations(): string[] {
    const violations = new Set<string>();
    if (this.plan.chains.length > MAX_READINESS_CHAINS) violations.add('R-8');
    if (this.accepted.size > MAX_READINESS_OBSERVATIONS) violations.add('R-8');
    if (this.seen.size !== this.accepted.size) violations.add('R-5');
    for (const profile of this.plan.chains) {
      const epoch = this.epochs.get(profile.chainId);
      const lifecycle = this.lifecycles.get(profile.chainId);
      const matching = this.observationsFor(profile.chainId).filter(
        (obs) => obs.epoch === epoch,
      );
      if (matching.some((obs) => obs.halted)) violations.add('R-1');
      if (
        new Set(matching.map((obs) => obs.observerId)).size <
        profile.minObservers
      )
        violations.add('R-2');
      if (lifecycle === 'halted' || lifecycle === 'restarting')
        violations.add('R-3');
      if (epoch < profile.restartEpoch) violations.add('R-4');
      if (
        matching.some(
          (obs) => obs.headBlock - obs.pinnedBlock < profile.minConfirmations,
        )
      )
        violations.add('R-7');
    }
    return [...violations];
  }

  private observationsFor(chainId: string): ReadinessObservation[] {
    return [...this.accepted.values()].filter((obs) => obs.chainId === chainId);
  }

  private observationKey(observation: ReadinessObservation): string {
    return [
      observation.chainId,
      observation.observerId,
      observation.epoch,
      observation.pinnedBlock,
    ].join('|');
  }

  private assertOperator(operator: string): void {
    if (!this.operators.has(operator))
      throw new ReadinessError('unauthorized-operator');
  }

  private assertChain(chainId: string): void {
    if (!this.profiles.has(chainId))
      throw new ReadinessError('unsupported-chain');
  }
}

export function testProfile(
  overrides: Partial<ChainReadinessProfile> = {},
): ChainReadinessProfile {
  return {
    chainId: 'evm:1',
    parameterSetVersion: READINESS_PARAMETER_SET,
    minObservers: 2,
    minConfirmations: 12,
    maxHeadLagBlocks: 20,
    maxInFlightMessages: 100,
    restartEpoch: 1,
    ...overrides,
  };
}

export function testPlan(
  overrides: Partial<ReadinessPlan> = {},
): ReadinessPlan {
  return {
    schemaVersion: READINESS_SCHEMA_VERSION,
    parameterSetVersion: READINESS_PARAMETER_SET,
    releaseId: 'rel-readiness-1',
    chains: [testProfile(), testProfile({ chainId: 'soroban:stellar' })],
    observers: ['observer-a', 'observer-b', 'observer-c'],
    operators: ['operator'],
    supportedAssets: [
      {
        assetId: 'evm:1:native',
        chainId: 'evm:1',
        kind: 'native',
        symbol: 'ETH',
        decimals: 18,
      },
      {
        assetId: 'evm:1:0x0000000000000000000000000000000000000001',
        chainId: 'evm:1',
        kind: 'wrapped-native',
        symbol: 'WETH',
        decimals: 18,
        wrappedNativeOf: 'evm:1:native',
      },
      {
        assetId: 'soroban:stellar:native',
        chainId: 'soroban:stellar',
        kind: 'native',
        symbol: 'XLM',
        decimals: 7,
      },
    ],
    providerTimeout: {
      timeoutMs: 5_000,
      maxFallbacks: 2,
      allowRetry: false,
    },
    ...overrides,
  };
}

export function testObservation(
  overrides: Partial<ReadinessObservation> = {},
): ReadinessObservation {
  return {
    observerId: 'observer-a',
    chainId: 'evm:1',
    epoch: 1,
    headBlock: 100,
    pinnedBlock: 88,
    halted: false,
    inFlightMessages: 0,
    observedAt: 1_700_000_000_000,
    ...overrides,
  };
}
