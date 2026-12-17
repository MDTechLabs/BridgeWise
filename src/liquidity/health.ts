export interface LiquidityHealthConfig {
  /** Utilization (0..1) at or above which a warning alert is raised. */
  utilizationWarningThreshold: number;
  /** Utilization (0..1) at or above which a critical alert is raised. */
  utilizationCriticalThreshold: number;
  /** Minimum free liquidity (in reserve units) below which a warning alert is raised. */
  minFreeLiquidityWarning: number;
  /** Minimum free liquidity (in reserve units) below which a critical alert is raised. */
  minFreeLiquidityCritical: number;
  /** Maximum age (ms) of a reservation before it is considered stale. */
  staleReservationAgeMs: number;
  /** Maximum age (ms) of an outstanding obligation before it is considered overdue. */
  overdueObligationAgeMs: number;
  /** Optional clock override (ms since epoch) for deterministic tests. */
  now?: () => number;
}

export interface LiquidityReservation {
  id: string;
  amount: number;
  /** Expiry timestamp (ms since epoch). Reservations at or past expiry are not active. */
  expiresAt: number;
  createdAt?: number;
}

export interface OutstandingObligation {
  id: string;
  amount: number;
  /** Creation timestamp (ms since epoch) used for overdue detection. */
  createdAt?: number;
}

export interface LiquidityHealthInput {
  /** Total reserves held by the pool/treasury (in reserve units). */
  totalReserves: number;
  /** Pending user transfer obligations that must remain backed. */
  outstandingObligations: OutstandingObligation[];
  /** Active liquidity reservations. */
  reservations: LiquidityReservation[];
  /** Optional configured cap on total exposure (reserves + obligations). */
  exposureCap?: number;
  /** Optional provider health flag from upstream checks. */
  providerHealthy?: boolean;
}

export type LiquidityAlertSeverity = 'info' | 'warning' | 'critical';

export interface LiquidityAlert {
  code: string;
  severity: LiquidityAlertSeverity;
  message: string;
  details?: Record<string, unknown>;
}

export interface LiquidityHealthMetrics {
  totalReserves: number;
  outstandingObligationTotal: number;
  activeReservationTotal: number;
  expiredReservationTotal: number;
  /** Reserves available to back new transfers: reserves - obligations - active reservations. */
  availableLiquidity: number;
  /** Utilization of reserves by obligations + active reservations (0..1+). */
  utilization: number;
  /** Utilization of reserves by obligations only (0..1+). */
  obligationUtilization: number;
  /** Utilization of reserves by active reservations only (0..1+). */
  reservationUtilization: number;
  /** Whether obligations alone are fully backed by reserves. */
  obligationsBacked: boolean;
  /** Whether obligations + active reservations are fully backed by reserves. */
  fullyBacked: boolean;
  /** Number of active reservations. */
  activeReservationCount: number;
  /** Number of expired reservations (excluded from active totals). */
  expiredReservationCount: number;
  /** Number of stale active reservations. */
  staleReservationCount: number;
  /** Number of overdue outstanding obligations. */
  overdueObligationCount: number;
  /** Exposure relative to cap (0..1+), when a cap is configured. */
  exposureRatio?: number;
  /** Overall health status. */
  status: 'healthy' | 'degraded' | 'unhealthy';
  alerts: LiquidityAlert[];
}

const DEFAULT_CONFIG: LiquidityHealthConfig = {
  utilizationWarningThreshold: 0.75,
  utilizationCriticalThreshold: 0.9,
  minFreeLiquidityWarning: 0,
  minFreeLiquidityCritical: 0,
  staleReservationAgeMs: 5 * 60 * 1000,
  overdueObligationAgeMs: 30 * 60 * 1000,
};

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function sanitizeAmount(value: unknown): number {
  return isFiniteNonNegative(value) ? value : 0;
}

function safeRatio(numerator: number, denominator: number): number {
  if (!Number.isFinite(numerator) || numerator <= 0) return 0;
  if (!Number.isFinite(denominator) || denominator <= 0) return Number.POSITIVE_INFINITY;
  return numerator / denominator;
}

/**
 * Computes liquidity health metrics and alerts for a pool/treasury.
 *
 * Accounting equation:
 *   availableLiquidity = totalReserves - outstandingObligationTotal - activeReservationTotal
 *
 * Expired reservations are excluded from active reservations so they no longer
 * reduce available liquidity, while still being reported for observability.
 */
export function computeLiquidityHealth(
  input: LiquidityHealthInput,
  config: Partial<LiquidityHealthConfig> = {},
): LiquidityHealthMetrics {
  const cfg: LiquidityHealthConfig = { ...DEFAULT_CONFIG, ...config };
  const now = cfg.now ? cfg.now() : Date.now();

  const totalReserves = sanitizeAmount(input?.totalReserves);

  const obligations = Array.isArray(input?.outstandingObligations)
    ? input.outstandingObligations
    : [];
  const reservations = Array.isArray(input?.reservations) ? input.reservations : [];

  let outstandingObligationTotal = 0;
  let overdueObligationCount = 0;
  for (const obligation of obligations) {
    const amount = sanitizeAmount(obligation?.amount);
    outstandingObligationTotal += amount;
    if (
      typeof obligation?.createdAt === 'number' &&
      Number.isFinite(obligation.createdAt) &&
      now - obligation.createdAt > cfg.overdueObligationAgeMs
    ) {
      overdueObligationCount += 1;
    }
  }

  let activeReservationTotal = 0;
  let expiredReservationTotal = 0;
  let activeReservationCount = 0;
  let expiredReservationCount = 0;
  let staleReservationCount = 0;

  for (const reservation of reservations) {
    const amount = sanitizeAmount(reservation?.amount);
    const expiresAt = reservation?.expiresAt;
    const isExpired =
      typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= now;

    if (isExpired) {
      expiredReservationTotal += amount;
      expiredReservationCount += 1;
      continue;
    }

    activeReservationTotal += amount;
    activeReservationCount += 1;

    if (
      typeof reservation?.createdAt === 'number' &&
      Number.isFinite(reservation.createdAt) &&
      now - reservation.createdAt > cfg.staleReservationAgeMs
    ) {
      staleReservationCount += 1;
    }
  }

  const availableLiquidity =
    totalReserves - outstandingObligationTotal - activeReservationTotal;

  const utilization = safeRatio(
    outstandingObligationTotal + activeReservationTotal,
    totalReserves,
  );
  const obligationUtilization = safeRatio(outstandingObligationTotal, totalReserves);
  const reservationUtilization = safeRatio(activeReservationTotal, totalReserves);

  const obligationsBacked = outstandingObligationTotal <= totalReserves;
  const fullyBacked = availableLiquidity >= 0;

  const alerts: LiquidityAlert[] = [];

  if (!obligationsBacked) {
    alerts.push({
      code: 'OBLIGATIONS_UNBACKED',
      severity: 'critical',
      message: 'Outstanding transfer obligations exceed total reserves.',
      details: { totalReserves, outstandingObligationTotal },
    });
  }

  if (!fullyBacked) {
    alerts.push({
      code: 'RESERVES_INSUFFICIENT',
      severity: 'critical',
      message: 'Reserves do not cover outstanding obligations and active reservations.',
      details: {
        totalReserves,
        outstandingObligationTotal,
        activeReservationTotal,
        availableLiquidity,
      },
    });
  }

  if (utilization >= cfg.utilizationCriticalThreshold) {
    alerts.push({
      code: 'UTILIZATION_CRITICAL',
      severity: 'critical',
      message: 'Liquidity utilization has reached the critical threshold.',
      details: { utilization, threshold: cfg.utilizationCriticalThreshold },
    });
  } else if (utilization >= cfg.utilizationWarningThreshold) {
    alerts.push({
      code: 'UTILIZATION_WARNING',
      severity: 'warning',
      message: 'Liquidity utilization has reached the warning threshold.',
      details: { utilization, threshold: cfg.utilizationWarningThreshold },
    });
  }

  if (availableLiquidity <= cfg.minFreeLiquidityCritical) {
    alerts.push({
      code: 'FREE_LIQUIDITY_CRITICAL',
      severity: 'critical',
      message: 'Free liquidity is at or below the critical minimum.',
      details: { availableLiquidity, threshold: cfg.minFreeLiquidityCritical },
    });
  } else if (availableLiquidity <= cfg.minFreeLiquidityWarning) {
    alerts.push({
      code: 'FREE_LIQUIDITY_WARNING',
      severity: 'warning',
      message: 'Free liquidity is at or below the warning minimum.',
      details: { availableLiquidity, threshold: cfg.minFreeLiquidityWarning },
    });
  }

  if (staleReservationCount > 0) {
    alerts.push({
      code: 'STALE_RESERVATIONS',
      severity: 'warning',
      message: 'One or more active reservations have exceeded the stale age threshold.',
      details: { staleReservationCount, thresholdMs: cfg.staleReservationAgeMs },
    });
  }

  if (overdueObligationCount > 0) {
    alerts.push({
      code: 'OVERDUE_OBLIGATIONS',
      severity: 'warning',
      message: 'One or more outstanding obligations have exceeded the overdue age threshold.',
      details: { overdueObligationCount, thresholdMs: cfg.overdueObligationAgeMs },
    });
  }

  let exposureRatio: number | undefined;
  if (isFiniteNonNegative(input?.exposureCap) && input.exposureCap! > 0) {
    const exposure = outstandingObligationTotal + activeReservationTotal;
    exposureRatio = safeRatio(exposure, input.exposureCap!);
    if (exposureRatio >= 1) {
      alerts.push({
        code: 'EXPOSURE_CAP_EXCEEDED',
        severity: 'critical',
        message: 'Total exposure exceeds the configured exposure cap.',
        details: { exposure, exposureCap: input.exposureCap, exposureRatio },
      });
    } else if (exposureRatio >= cfg.utilizationWarningThreshold) {
      alerts.push({
        code: 'EXPOSURE_CAP_WARNING',
        severity: 'warning',
        message: 'Total exposure is approaching the configured exposure cap.',
        details: { exposure, exposureCap: input.exposureCap, exposureRatio },
      });
    }
  }

  if (input?.providerHealthy === false) {
    alerts.push({
      code: 'PROVIDER_UNHEALTHY',
      severity: 'warning',
      message: 'Upstream liquidity provider reported unhealthy.',
    });
  }

  const hasCritical = alerts.some((a) => a.severity === 'critical');
  const hasWarning = alerts.some((a) => a.severity === 'warning');
  const status: LiquidityHealthMetrics['status'] = hasCritical
    ? 'unhealthy'
    : hasWarning
      ? 'degraded'
      : 'healthy';

  return {
    totalReserves,
    outstandingObligationTotal,
    activeReservationTotal,
    expiredReservationTotal,
    availableLiquidity,
    utilization,
    obligationUtilization,
    reservationUtilization,
    obligationsBacked,
    fullyBacked,
    activeReservationCount,
    expiredReservationCount,
    staleReservationCount,
    overdueObligationCount,
    exposureRatio,
    status,
    alerts,
  };
}

/**
 * Backwards-compatible provider health check. Returns true when the provider
 * reports healthy (or when no signal is supplied).
 */
export function checkProviderHealth(providerHealthy: boolean = true): boolean {
  return providerHealthy === true;
}