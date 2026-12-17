/**
 * Execution-layer access to Stellar bridge route locks.
 * Locks are keyed by execution ID so preparation and signing share one route.
 */
import {
  StellarBridgeRouteLockService,
  DEFAULT_ROUTE_LOCK_DURATION_MS,
} from '../routing/locks/stellar';
import type {
  LockedBridgeRoute,
  RouteLockConfig,
  RouteLockRecord,
  RouteLockResult,
  RouteUpdateGuardResult,
  RouteLockStatus,
} from '../routing/locks/stellar';

export {
  StellarBridgeRouteLockService,
  DEFAULT_ROUTE_LOCK_DURATION_MS,
};
export type {
  LockedBridgeRoute,
  RouteLockConfig,
  RouteLockRecord,
  RouteLockResult,
  RouteUpdateGuardResult,
  RouteLockStatus,
};

/**
 * Provider circuit-breaker probe status as observed by the routing layer.
 * `tripped` providers must never be used to acquire an execution lock, and
 * `unprobed` providers are treated as unsafe until a recovery probe succeeds.
 */
export type ProviderProbeStatus = 'healthy' | 'tripped' | 'unprobed';

/**
 * Minimal view of a provider's circuit-breaker state required by the
 * execution-layer lock guard. Implementations may be backed by the routing
 * layer's circuit breaker registry.
 */
export interface ProviderProbeRegistry {
  /** Returns the current probe status for a provider id. */
  getStatus(providerId: string): ProviderProbeStatus | undefined;
  /** Optional: returns the timestamp (ms) of the last successful probe. */
  getLastProbeAt?(providerId: string): number | undefined;
}

/** Reasons an execution route lock acquisition can be refused. */
export type RouteLockRefusalReason =
  | 'route_expired'
  | 'provider_tripped'
  | 'provider_unprobed'
  | 'chain_id_mismatch'
  | 'contract_target_mismatch'
  | 'invalid_route';

/** Result of a refused lock acquisition. */
export interface RouteLockRefusal {
  ok: false;
  reason: RouteLockRefusalReason;
  message: string;
  executionId: string;
  providerId?: string;
  routeId?: string;
}

/** Result of a successful lock acquisition. */
export interface RouteLockAcquisition {
  ok: true;
  lock: RouteLockResult;
  route: LockedBridgeRoute;
  /** Snapshot of the validation performed at acquisition time. */
  validatedAt: number;
  providerStatus: ProviderProbeStatus;
}

export type RouteLockAcquisitionResult = RouteLockAcquisition | RouteLockRefusal;

/**
 * Execution-time preconditions that must be revalidated when acquiring a
 * route lock. All external/provider data is treated as untrusted.
 */
export interface RouteLockPreconditions {
  /** Expected chain id for the execution (e.g. Stellar network passphrase hash or EVM chain id). */
  chainId: string | number;
  /** Allow-listed contract targets (bridge/router contracts) for this execution. */
  allowedContractTargets: readonly string[];
  /** Optional clock override for deterministic tests. */
  now?: number;
  /** Optional skew (ms) applied when comparing quote validity windows. */
  clockSkewMs?: number;
}

/** Configuration for the guarded execution route lock service. */
export interface GuardedRouteLockConfig extends RouteLockConfig {
  /** Registry used to check provider circuit-breaker probe status. */
  probeRegistry: ProviderProbeRegistry;
  /** Default clock skew (ms) tolerated when validating quote expiry. */
  clockSkewMs?: number;
}

const DEFAULT_CLOCK_SKEW_MS = 0;

function normalizeTarget(target: string): string {
  return target.trim().toLowerCase();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Validates a locked route against execution-time preconditions.
 * Returns a refusal reason when the route is unsafe to lock, otherwise null.
 */
export function validateRouteForLock(
  route: LockedBridgeRoute,
  preconditions: RouteLockPreconditions,
  providerStatus: ProviderProbeStatus,
): { reason: RouteLockRefusalReason; message: string } | null {
  const now = preconditions.now ?? Date.now();
  const skew = preconditions.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;

  if (!route || !isNonEmptyString(route.routeId) || !isNonEmptyString(route.providerId)) {
    return {
      reason: 'invalid_route',
      message: 'Route is missing required identity fields (routeId/providerId).',
    };
  }

  // Provider circuit-breaker gate: tripped or unprobed providers are unsafe.
  if (providerStatus === 'tripped') {
    return {
      reason: 'provider_tripped',
      message: `Provider "${route.providerId}" circuit breaker is tripped; refusing to lock route.`,
    };
  }
  if (providerStatus !== 'healthy') {
    return {
      reason: 'provider_unprobed',
      message: `Provider "${route.providerId}" has not passed a recovery probe; refusing to lock route.`,
    };
  }

  // Quote validity window: refuse expired or not-yet-valid quotes.
  const validUntil = route.validUntil;
  if (typeof validUntil !== 'number' || !Number.isFinite(validUntil)) {
    return {
      reason: 'invalid_route',
      message: 'Route is missing a finite validity window (validUntil).',
    };
  }
  if (validUntil + skew <= now) {
    return {
      reason: 'route_expired',
      message: `Route "${route.routeId}" expired at ${new Date(validUntil).toISOString()}; refusing to lock.`,
    };
  }
  const validFrom = (route as { validFrom?: number }).validFrom;
  if (typeof validFrom === 'number' && Number.isFinite(validFrom) && validFrom - skew > now) {
    return {
      reason: 'invalid_route',
      message: `Route "${route.routeId}" is not yet valid until ${new Date(validFrom).toISOString()}.`,
    };
  }

  // Chain id revalidation.
  const routeChainId = (route as { chainId?: string | number }).chainId;
  if (routeChainId === undefined || routeChainId === null) {
    return {
      reason: 'chain_id_mismatch',
      message: 'Route is missing chainId; refusing to lock.',
    };
  }
  if (String(routeChainId) !== String(preconditions.chainId)) {
    return {
      reason: 'chain_id_mismatch',
      message: `Route chainId "${String(routeChainId)}" does not match expected "${String(preconditions.chainId)}".`,
    };
  }

  // Contract target revalidation against the allow-list.
  const targets = (route as { contractTargets?: readonly string[] }).contractTargets
    ?? ((route as { contractTarget?: string }).contractTarget
      ? [(route as { contractTarget: string }).contractTarget]
      : []);
  if (!Array.isArray(targets) || targets.length === 0) {
    return {
      reason: 'contract_target_mismatch',
      message: 'Route is missing contract targets; refusing to lock.',
    };
  }
  const allowed = new Set(preconditions.allowedContractTargets.map(normalizeTarget));
  for (const target of targets) {
    if (!isNonEmptyString(target) || !allowed.has(normalizeTarget(target))) {
      return {
        reason: 'contract_target_mismatch',
        message: `Route contract target "${String(target)}" is not in the allow-list.`,
      };
    }
  }

  return null;
}

/**
 * Execution-layer route lock service that enforces route validity and
 * provider circuit-breaker probe status before acquiring a lock.
 */
export class GuardedStellarBridgeRouteLockService extends StellarBridgeRouteLockService {
  private readonly probeRegistry: ProviderProbeRegistry;
  private readonly defaultClockSkewMs: number;

  constructor(config: GuardedRouteLockConfig) {
    super(config);
    if (!config.probeRegistry) {
      throw new Error('GuardedStellarBridgeRouteLockService requires a probeRegistry.');
    }
    this.probeRegistry = config.probeRegistry;
    this.defaultClockSkewMs = config.clockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
  }

  /**
   * Acquires a route lock only after revalidating route validity, provider
   * probe status, chain id and contract targets.
   */
  async acquireGuardedLock(
    executionId: string,
    route: LockedBridgeRoute,
    preconditions: RouteLockPreconditions,
  ): Promise<RouteLockAcquisitionResult> {
    const providerId = route?.providerId;
    const providerStatus: ProviderProbeStatus =
      (providerId ? this.probeRegistry.getStatus(providerId) : undefined) ?? 'unprobed';

    const refusal = validateRouteForLock(
      route,
      { ...preconditions, clockSkewMs: preconditions.clockSkewMs ?? this.defaultClockSkewMs },
      providerStatus,
    );

    if (refusal) {
      return {
        ok: false,
        reason: refusal.reason,
        message: refusal.message,
        executionId,
        providerId,
        routeId: route?.routeId,
      };
    }

    const lock = await this.acquireLock(executionId, route);
    if (!lock || (lock as { ok?: boolean }).ok === false) {
      return {
        ok: false,
        reason: 'invalid_route',
        message: 'Route lock acquisition failed.',
        executionId,
        providerId,
        routeId: route.routeId,
      };
    }

    return {
      ok: true,
      lock,
      route,
      validatedAt: preconditions.now ?? Date.now(),
      providerStatus,
    };
  }
}

/**
 * Error codes raised when a locked route fails execution-time revalidation.
 * Every failure is terminal for the execution attempt: no fallback route is
 * ever selected implicitly, the caller must re-quote and re-lock explicitly.
 */
export type RouteRevalidationErrorCode =
  | 'ROUTE_LOCK_MISSING'
  | 'ROUTE_LOCK_EXPIRED'
  | 'ROUTE_LOCK_CONSUMED'
  | 'CHAIN_ID_MISMATCH'
  | 'UNSUPPORTED_CHAIN'
  | 'UNSUPPORTED_ASSET'
  | 'UNSUPPORTED_INTERMEDIARY_TOKEN'
  | 'INVALID_CONTRACT_TARGET'
  | 'QUOTE_STALE'
  | 'QUOTE_EXPIRED'
  | 'QUOTE_MALFORMED'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_ALLOWANCE'
  | 'PRICE_IMPACT_EXCEEDED'
  | 'REVALIDATION_TIMEOUT'
  | 'REVALIDATION_UNAVAILABLE';

export class RouteRevalidationError extends Error {
  readonly code: RouteRevalidationErrorCode;
  readonly executionId: string;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: RouteRevalidationErrorCode,
    executionId: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'RouteRevalidationError';
    this.code = code;
    this.executionId = executionId;
    this.details = Object.freeze({ ...details });
  }
}

/** Supported chain/asset registry entry used to validate untrusted provider data. */
export interface SupportedChainAsset {
  chainId: string;
  /** Native asset symbol, e.g. "XLM" or "ETH". */
  nativeSymbol: string;
  /** Assets (contract addresses or canonical symbols) accepted on this chain. */
  assets: readonly string[];
  /** Intermediary tokens permitted in multi-hop routes on this chain. */
  allowedIntermediaryTokens: readonly string[];
  /** Contract targets that may be called during execution on this chain. */
  allowedContractTargets: readonly string[];
}

export interface RouteRevalidationPolicy {
  /** Maximum age of the quote at execution time, in milliseconds. */
  maxQuoteAgeMs: number;
  /** Maximum price impact (in basis points) tolerated for the route. */
  maxPriceImpactBps: number;
  /** Upper bound for the whole revalidation, in milliseconds. */
  timeoutMs: number;
  /** Supported chain/asset registry. */
  registry: readonly SupportedChainAsset[];
}

export interface RouteRevalidationInputs {
  executionId: string;
  /** Chain ID the execution is about to be submitted on. */
  chainId: string;
  /** Contract targets the execution will call, in call order. */
  contractTargets: readonly string[];
  /** Sender balance per asset (base units, as decimal strings). */
  balances: Readonly<Record<string, string>>;
  /** Sender allowance per asset (base units, as decimal strings). */
  allowances: Readonly<Record<string, string>>;
  /** Amount required for the route, in base units, as a decimal string. */
  requiredAmount: string;
  /** Asset the required amount is denominated in. */
  requiredAsset: string;
  /** Current time in milliseconds since epoch. */
  nowMs: number;
}

export interface RouteRevalidationOutcome {
  executionId: string;
  ok: boolean;
  code?: RouteRevalidationErrorCode;
  /** Non-secret decision inputs recorded for telemetry. */
  inputs: Readonly<Record<string, unknown>>;
  durationMs: number;
}

/** Telemetry sink. Implementations must never persist secrets or signing material. */
export interface RouteRevalidationTelemetry {
  record(outcome: RouteRevalidationOutcome): void;
}

const noopTelemetry: RouteRevalidationTelemetry = { record: () => undefined };

function parseBaseUnits(value: string | undefined): bigint | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  try {
    return BigInt(value.trim());
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new RouteRevalidationError('REVALIDATION_TIMEOUT', 'unknown', 'Route revalidation timed out')),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Revalidates a locked route immediately before submission.
 *
 * All provider/RPC-derived data is treated as untrusted: chain IDs, contract
 * targets, intermediary tokens, balances, allowances and quote freshness are
 * checked against the supported registry and the lock record. Any failure
 * rejects execution with a `RouteRevalidationError`; no fallback route is
 * selected.
 */
export class RouteRevalidationService {
  constructor(
    private readonly policy: RouteRevalidationPolicy,
    private readonly telemetry: RouteRevalidationTelemetry = noopTelemetry,
  ) {}

  async revalidate(
    record: RouteLockRecord | null | undefined,
    inputs: RouteRevalidationInputs,
  ): Promise<LockedBridgeRoute> {
    const startedAt = Date.now();
    const safeInputs: Record<string, unknown> = {
      executionId: inputs.executionId,
      chainId: inputs.chainId,
      contractTargetCount: inputs.contractTargets.length,
      requiredAsset: inputs.requiredAsset,
      requiredAmount: inputs.requiredAmount,
      nowMs: inputs.nowMs,
    };

    const fail = (code: RouteRevalidationErrorCode, message: string, details: Record<string, unknown> = {}): never => {
      const durationMs = Date.now() - startedAt;
      this.telemetry.record({
        executionId: inputs.executionId,
        ok: false,
        code,
        inputs: safeInputs,
        durationMs,
      });
      throw new RouteRevalidationError(code, inputs.executionId, message, details);
    };

    try {
      return await withTimeout(this.doRevalidate(record, inputs, safeInputs, fail), this.policy.timeoutMs);
    } catch (err) {
      if (err instanceof RouteRevalidationError) {
        if (err.code === 'REVALIDATION_TIMEOUT') {
          this.telemetry.record({
            executionId: inputs.executionId,
            ok: false,
            code: 'REVALIDATION_TIMEOUT',
            inputs: safeInputs,
            durationMs: Date.now() - startedAt,
          });
        }
        throw err;
      }
      const durationMs = Date.now() - startedAt;
      this.telemetry.record({
        executionId: inputs.executionId,
        ok: false,
        code: 'REVALIDATION_UNAVAILABLE',
        inputs: safeInputs,
        durationMs,
      });
      throw new RouteRevalidationError(
        'REVALIDATION_UNAVAILABLE',
        inputs.executionId,
        'Route revalidation failed due to an unexpected error',
      );
    }
  }

  private async doRevalidate(
    record: RouteLockRecord | null | undefined,
    inputs: RouteRevalidationInputs,
    safeInputs: Record<string, unknown>,
    fail: (code: RouteRevalidationErrorCode, message: string, details?: Record<string, unknown>) => never,
  ): Promise<LockedBridgeRoute> {
    if (!record) {
      fail('ROUTE_LOCK_MISSING', 'No locked route found for execution');
    }
    const lock = record as RouteLockRecord;

    if (lock.status === 'consumed') {
      fail('ROUTE_LOCK_CONSUMED', 'Route lock has already been consumed');
    }
    if (lock.status === 'expired' || (lock.expiresAtMs !== undefined && inputs.nowMs > lock.expiresAtMs)) {
      fail('ROUTE_LOCK_EXPIRED', 'Route lock has expired', { expiresAtMs: lock.expiresAtMs });
    }

    const route = lock.route as LockedBridgeRoute | undefined;
    if (!route) {
      fail('ROUTE_LOCK_MISSING', 'Route lock record does not contain a route');
    }
    const lockedRoute = route as LockedBridgeRoute;

    // Chain ID must match the lock and be in the supported registry.
    const chainEntry = this.policy.registry.find((c) => c.chainId === inputs.chainId);
    if (!chainEntry) {
      fail('UNSUPPORTED_CHAIN', `Chain ${inputs.chainId} is not supported`, { chainId: inputs.chainId });
    }
    const lockedChainId = (lockedRoute as unknown as { chainId?: string }).chainId;
    if (lockedChainId !== undefined && lockedChainId !== inputs.chainId) {
      fail('CHAIN_ID_MISMATCH', 'Execution chain ID does not match locked route chain ID', {
        expected: lockedChainId,
        actual: inputs.chainId,
      });
    }

    // Contract targets must be allowlisted for the chain.
    for (const target of inputs.contractTargets) {
      if (!chainEntry!.allowedContractTargets.includes(target)) {
        fail('INVALID_CONTRACT_TARGET', `Contract target ${target} is not allowed on chain ${inputs.chainId}`, {
          target,
        });
      }
    }

    // Intermediary tokens in the route must be supported on the chain.
    const intermediaries = (lockedRoute as unknown as { intermediaryTokens?: readonly string[] }).intermediaryTokens ?? [];
    for (const token of intermediaries) {
      if (!chainEntry!.allowedIntermediaryTokens.includes(token)) {
        fail('UNSUPPORTED_INTERMEDIARY_TOKEN', `Intermediary token ${token} is not supported on chain ${inputs.chainId}`, {
          token,
        });
      }
    }

    // Required asset must be supported on the chain.
    if (!chainEntry!.assets.includes(inputs.requiredAsset)) {
      fail('UNSUPPORTED_ASSET', `Asset ${inputs.requiredAsset} is not supported on chain ${inputs.chainId}`, {
        asset: inputs.requiredAsset,
      });
    }

    // Quote freshness: reject stale or expired quotes.
    const quote = (lockedRoute as unknown as { quote?: { createdAtMs?: number; expiresAtMs?: number } }).quote;
    if (quote) {
      if (quote.expiresAtMs !== undefined && inputs.nowMs > quote.expiresAtMs) {
        fail('QUOTE_EXPIRED', 'Locked quote has expired', { expiresAtMs: quote.expiresAtMs });
      }
      if (quote.createdAtMs !== undefined && inputs.nowMs - quote.createdAtMs > this.policy.maxQuoteAgeMs) {
        fail('QUOTE_STALE', 'Locked quote is stale', {
          ageMs: inputs.nowMs - quote.createdAtMs,
          maxQuoteAgeMs: this.policy.maxQuoteAgeMs,
        });
      }
    }

    // Price impact policy compliance.
    const priceImpactBps = (lockedRoute as unknown as { priceImpactBps?: number }).priceImpactBps;
    if (priceImpactBps !== undefined && priceImpactBps > this.policy.maxPriceImpactBps) {
      fail('PRICE_IMPACT_EXCEEDED', 'Route price impact exceeds policy maximum', {
        priceImpactBps,
        maxPriceImpactBps: this.policy.maxPriceImpactBps,
      });
    }

    // Balance and allowance checks.
    const required = parseBaseUnits(inputs.requiredAmount);
    if (required === null) {
      fail('QUOTE_MALFORMED', 'Required amount is not a valid base-unit integer');
    }
    const balance = parseBaseUnits(inputs.balances[inputs.requiredAsset]);
    if (balance === null || balance < required!) {
      fail('INSUFFICIENT_BALANCE', `Insufficient ${inputs.requiredAsset} balance for route`, {
        asset: inputs.requiredAsset,
        required: inputs.requiredAmount,
      });
    }
    const allowance = parseBaseUnits(inputs.allowances[inputs.requiredAsset]);
    if (allowance === null || allowance < required!) {
      fail('INSUFFICIENT_ALLOWANCE', `Insufficient ${inputs.requiredAsset} allowance for route`, {
        asset: inputs.requiredAsset,
        required: inputs.requiredAmount,
      });
    }

    this.telemetry.record({
      executionId: inputs.executionId,
      ok: true,
      inputs: safeInputs,
      durationMs: 0,
    });

    return lockedRoute;
  }
}
