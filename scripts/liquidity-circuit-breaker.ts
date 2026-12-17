export type LiquidityState = {
  providerHealthy?: boolean;
  providerTimeouts?: number;
  maxProviderTimeouts?: number;
  lowLiquidityFailure?: boolean;
  unsafeFallback?: boolean;
  available: bigint;
  minReserve: bigint;
  depletionWindow: bigint;
  maxDepletion: bigint;
  /** Total value reserved by pending/in-flight transfer obligations. */
  outstandingObligations?: bigint;
  /** Value of reservations whose expiry timestamp has passed but not yet released. */
  expiredReservations?: bigint;
  /** Optional utilization cap (reserved / available) expressed as basis points (10000 = 100%). */
  maxUtilizationBps?: bigint;
  /** Optional hard cap on total outstanding obligations. */
  maxOutstandingObligations?: bigint;
  /** Optional timestamp (seconds) used to evaluate reservation expiry. */
  now?: bigint;
  /** Optional list of reservation records for expiry evaluation. */
  reservations?: ReadonlyArray<LiquidityReservation>;
};

export type LiquidityReservation = {
  id: string;
  amount: bigint;
  /** Expiry timestamp in seconds. A reservation is expired when now >= expiresAt. */
  expiresAt: bigint;
  released?: boolean;
};

export type CircuitBreakerReason =
  | 'ok'
  | 'invalid_state'
  | 'min_reserve_breached'
  | 'depletion_rate_breached'
  | 'provider_unhealthy'
  | 'provider_timeout_threshold_breached'
  | 'low_liquidity_failure'
  | 'unsafe_fallback_route'
  | 'expired_reservations_pending'
  | 'outstanding_obligations_exceed_reserve'
  | 'utilization_cap_breached'
  | 'outstanding_obligations_cap_breached';

export type CircuitBreakerMetrics = {
  available: bigint;
  minReserve: bigint;
  depletionWindow: bigint;
  maxDepletion: bigint;
  outstandingObligations: bigint;
  expiredReservations: bigint;
  /** Available liquidity net of outstanding obligations (may be negative). */
  freeLiquidity: bigint;
  /** Utilization in basis points (outstanding / available * 10000), 0 when available is 0. */
  utilizationBps: bigint;
  /** True when reserve health is unhealthy (open breaker or negative free liquidity). */
  unhealthy: boolean;
};

export type CircuitBreakerDecision = {
  open: boolean;
  reason: CircuitBreakerReason;
  metrics: CircuitBreakerMetrics;
};

const BPS_DENOMINATOR = 10000n;

function sumExpiredReservations(
  reservations: ReadonlyArray<LiquidityReservation> | undefined,
  now: bigint | undefined,
): bigint {
  if (!reservations || now === undefined) return 0n;
  let total = 0n;
  for (const r of reservations) {
    if (r.released) continue;
    if (r.amount < 0n) continue;
    if (now >= r.expiresAt) total += r.amount;
  }
  return total;
}

export function evaluateCircuitBreaker(s: LiquidityState): CircuitBreakerDecision {
  const outstandingObligations = s.outstandingObligations ?? 0n;
  const expiredFromList = sumExpiredReservations(s.reservations, s.now);
  const expiredReservations = (s.expiredReservations ?? 0n) + expiredFromList;

  const freeLiquidity = s.available - outstandingObligations;
  const utilizationBps =
    s.available > 0n ? (outstandingObligations * BPS_DENOMINATOR) / s.available : 0n;

  const baseMetrics: CircuitBreakerMetrics = {
    available: s.available,
    minReserve: s.minReserve,
    depletionWindow: s.depletionWindow,
    maxDepletion: s.maxDepletion,
    outstandingObligations,
    expiredReservations,
    freeLiquidity,
    utilizationBps,
    unhealthy: false,
  };

  const invalid =
    s.available < 0n ||
    s.minReserve < 0n ||
    s.depletionWindow < 0n ||
    s.maxDepletion < 0n ||
    outstandingObligations < 0n ||
    expiredReservations < 0n ||
    (s.maxUtilizationBps !== undefined && s.maxUtilizationBps < 0n) ||
    (s.maxOutstandingObligations !== undefined && s.maxOutstandingObligations < 0n);

  if (invalid) {
    return {
      open: true,
      reason: 'invalid_state',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  const timeoutCount = s.providerTimeouts ?? 0;
  const timeoutLimit = s.maxProviderTimeouts ?? 1;
  let providerReason: CircuitBreakerReason | undefined;
  if (!Number.isSafeInteger(timeoutCount) || timeoutCount < 0 ||
      !Number.isSafeInteger(timeoutLimit) || timeoutLimit < 1) {
    providerReason = 'invalid_state';
  } else if (s.providerHealthy === false) {
    providerReason = 'provider_unhealthy';
  } else if (timeoutCount >= timeoutLimit) {
    providerReason = 'provider_timeout_threshold_breached';
  } else if (s.lowLiquidityFailure) {
    providerReason = 'low_liquidity_failure';
  } else if (s.unsafeFallback) {
    providerReason = 'unsafe_fallback_route';
  }
  if (providerReason) {
    return { open: true, reason: providerReason, metrics: { ...baseMetrics, unhealthy: true } };
  }

  if (s.available < s.minReserve) {
    return {
      open: true,
      reason: 'min_reserve_breached',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  if (s.depletionWindow > s.maxDepletion) {
    return {
      open: true,
      reason: 'depletion_rate_breached',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  if (expiredReservations > 0n) {
    return {
      open: true,
      reason: 'expired_reservations_pending',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  if (outstandingObligations > s.available) {
    return {
      open: true,
      reason: 'outstanding_obligations_exceed_reserve',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  if (s.maxOutstandingObligations !== undefined && outstandingObligations > s.maxOutstandingObligations) {
    return {
      open: true,
      reason: 'outstanding_obligations_cap_breached',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  if (s.maxUtilizationBps !== undefined && utilizationBps > s.maxUtilizationBps) {
    return {
      open: true,
      reason: 'utilization_cap_breached',
      metrics: { ...baseMetrics, unhealthy: true },
    };
  }

  return {
    open: false,
    reason: 'ok',
    metrics: { ...baseMetrics, unhealthy: freeLiquidity < 0n },
  };
}

/**
 * Returns the maximum amount that may be withdrawn without consuming reserves
 * backing pending user liabilities or breaching the configured minimum reserve.
 */
export function maxWithdrawable(s: LiquidityState): bigint {
  const outstandingObligations = s.outstandingObligations ?? 0n;
  const expiredFromList = sumExpiredReservations(s.reservations, s.now);
  const expiredReservations = (s.expiredReservations ?? 0n) + expiredFromList;

  if (
    s.available < 0n ||
    s.minReserve < 0n ||
    outstandingObligations < 0n ||
    expiredReservations < 0n
  ) {
    return 0n;
  }

  // Reserves backing pending liabilities: outstanding obligations plus any
  // expired-but-unreleased reservations (which must be released before funds
  // can be considered free).
  const reserved = outstandingObligations + expiredReservations;
  const free = s.available - reserved - s.minReserve;
  return free > 0n ? free : 0n;
}

/**
 * Evaluates whether a requested withdrawal is permitted under the current
 * liquidity state. Withdrawals cannot consume reserves backing pending user
 * liabilities or breach the minimum reserve.
 */
export function canWithdraw(s: LiquidityState, amount: bigint): { allowed: boolean; reason: CircuitBreakerReason } {
  if (amount < 0n) return { allowed: false, reason: 'invalid_state' };
  const decision = evaluateCircuitBreaker(s);
  if (decision.open) return { allowed: false, reason: decision.reason };
  const limit = maxWithdrawable(s);
  if (amount > limit) return { allowed: false, reason: 'outstanding_obligations_exceed_reserve' };
  return { allowed: true, reason: 'ok' };
}

export function isRouteSelectionAllowed(state: LiquidityState): boolean {
  return state.providerHealthy === true && !evaluateCircuitBreaker(state).open;
}
