/**
 * Execution-layer access to Stellar bridge route locks.
 * Locks are keyed by execution ID so preparation and signing share one route.
 *
 * The lock service binds an execution to a validated route identity and
 * validity window. Chain ID, contract targets, balances, allowances and quote
 * freshness are revalidated at lock time and again at execution time; any
 * stale or no-longer-valid route fails closed.
 */
export {
  StellarBridgeRouteLockService,
  DEFAULT_ROUTE_LOCK_DURATION_MS,
  DEFAULT_ROUTE_LOCK_MAX_AGE_MS,
  DEFAULT_ROUTE_LOCK_MIN_REMAINING_MS,
  RouteLockValidationError,
  RouteLockStaleError,
  RouteLockMismatchError,
} from '../routing/locks/stellar';
export type {
  LockedBridgeRoute,
  RouteLockConfig,
  RouteLockRecord,
  RouteLockResult,
  RouteUpdateGuardResult,
  RouteLockStatus,
  RouteLockValidationContext,
  RouteLockValidationResult,
  RouteLockRevalidationInput,
  RouteLockFailureReason,
  RouteLockTelemetryEvent,
} from '../routing/locks/stellar';