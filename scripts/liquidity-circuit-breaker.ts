export type LiquidityState = {
  available: bigint;
  minReserve: bigint;
  depletionWindow: bigint;
  maxDepletion: bigint;
  /** Optional provider health signals. Unknown/undefined provider health fails closed. */
  providerHealthy?: boolean;
  /** Number of consecutive provider timeouts observed within the current window. */
  providerTimeouts?: number;
  /** Maximum tolerated consecutive provider timeouts before the breaker opens. */
  maxProviderTimeouts?: number;
  /** Optional low-liquidity failure signal reported by the provider/relayer. */
  lowLiquidityFailure?: boolean;
  /** Optional flag indicating whether a fallback route would be unsafe to select. */
  unsafeFallback?: boolean;
};

export type CircuitBreakerReason =
  | 'ok'
  | 'invalid_state'
  | 'min_reserve_breached'
  | 'depletion_rate_breached'
  | 'provider_unhealthy'
  | 'provider_timeout_threshold_breached'
  | 'low_liquidity_failure'
  | 'unsafe_fallback_route';

export type CircuitBreakerResult = {
  open: boolean;
  reason: CircuitBreakerReason;
  /** True when the breaker opened because required health/liquidity data was unknown. */
  failClosed: boolean;
  /** True when fallback route selection must be blocked. */
  blockFallback: boolean;
};

const DEFAULT_MAX_PROVIDER_TIMEOUTS = 1;

export function evaluateCircuitBreaker(s: LiquidityState): CircuitBreakerResult {
  // Reject malformed or negative state; fail closed.
  if (
    s.available < 0n ||
    s.minReserve < 0n ||
    s.depletionWindow < 0n ||
    s.maxDepletion < 0n
  ) {
    return { open: true, reason: 'invalid_state', failClosed: true, blockFallback: true };
  }

  // Unknown provider health must fail closed rather than silently allowing routes.
  if (s.providerHealthy === undefined) {
    return { open: true, reason: 'provider_unhealthy', failClosed: true, blockFallback: true };
  }

  if (s.providerHealthy === false) {
    return { open: true, reason: 'provider_unhealthy', failClosed: false, blockFallback: true };
  }

  // Bound provider timeouts; unknown timeout count is treated as zero only when health is confirmed.
  const timeouts = s.providerTimeouts ?? 0;
  const maxTimeouts = s.maxProviderTimeouts ?? DEFAULT_MAX_PROVIDER_TIMEOUTS;
  if (timeouts < 0 || maxTimeouts < 0) {
    return { open: true, reason: 'invalid_state', failClosed: true, blockFallback: true };
  }
  if (timeouts >= maxTimeouts) {
    return {
      open: true,
      reason: 'provider_timeout_threshold_breached',
      failClosed: false,
      blockFallback: true,
    };
  }

  // Explicit low-liquidity failure signal from provider/relayer.
  if (s.lowLiquidityFailure === true) {
    return { open: true, reason: 'low_liquidity_failure', failClosed: false, blockFallback: true };
  }

  // Reserve and depletion checks.
  if (s.available < s.minReserve) {
    return { open: true, reason: 'min_reserve_breached', failClosed: false, blockFallback: true };
  }
  if (s.depletionWindow > s.maxDepletion) {
    return { open: true, reason: 'depletion_rate_breached', failClosed: false, blockFallback: true };
  }

  // Prevent unsafe fallback route selection even when primary state looks healthy.
  if (s.unsafeFallback === true) {
    return { open: true, reason: 'unsafe_fallback_route', failClosed: false, blockFallback: true };
  }

  return { open: false, reason: 'ok', failClosed: false, blockFallback: false };
}

/**
 * Convenience helper: returns true only when the breaker is closed and fallback is permitted.
 */
export function isRouteSelectionAllowed(s: LiquidityState): boolean {
  const result = evaluateCircuitBreaker(s);
  return !result.open && !result.blockFallback;
}