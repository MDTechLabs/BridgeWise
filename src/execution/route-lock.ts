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