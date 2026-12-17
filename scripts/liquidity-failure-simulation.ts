export type Provider = { id: string; capacity: number; domains: string[]; healthy: boolean };
export type Route = { id: string; requiredCapacity: number; providers: Provider[] };

export type ReservationStatus = 'active' | 'expired' | 'released';

export type Reservation = {
  id: string;
  routeId: string;
  providerId: string;
  amount: number;
  createdAt: number;
  expiresAt: number;
  status: ReservationStatus;
};

export type SimulationResult = {
  routeId: string;
  scenario: string;
  availableCapacity: number;
  fillable: boolean;
  failedProviders: string[];
  outstandingObligations: number;
  reservedCapacity: number;
  withdrawableCapacity: number;
  expiredReservations: string[];
  releasedReservations: string[];
  withdrawalAllowed: boolean;
  reserveHealthy: boolean;
};

export type FailureMode = 'domain' | 'timeout' | 'malformed' | 'low-liquidity' | 'reverted';

export type ProviderFailure = {
  providerId: string;
  mode: FailureMode;
  detail: string;
};

export type FallbackCandidate = {
  routeId: string;
  registryValid: boolean;
  preflightValid: boolean;
  fillable: boolean;
  availableCapacity: number;
  reasons: string[];
};

export type FallbackDecision = {
  selectedRouteId: string | null;
  candidates: FallbackCandidate[];
  rejectedRouteIds: string[];
  bounded: boolean;
};

export type TimeoutBudget = {
  perProviderTimeoutMs: number;
  totalBudgetMs: number;
};

export const DEFAULT_TIMEOUT_BUDGET: TimeoutBudget = {
  perProviderTimeoutMs: 2_000,
  totalBudgetMs: 5_000,
};

export type SimulationOptions = {
  now?: number;
  reservations?: Reservation[];
  withdrawalAmount?: number;
};

export function simulateDomainFailure(
  route: Route,
  failedDomain: string,
  options: SimulationOptions = {},
): SimulationResult {
  const now = options.now ?? Date.now();
  const reservations = options.reservations ?? [];
  const withdrawalAmount = options.withdrawalAmount ?? 0;

  const failedProviders = route.providers.filter((p) => p.domains.includes(failedDomain)).map((p) => p.id);
  const availableCapacity = route.providers
    .filter((p) => !p.domains.includes(failedDomain) && p.healthy)
    .reduce((sum, p) => sum + p.capacity, 0);

  const routeReservations = reservations.filter((r) => r.routeId === route.id);
  const expiredReservations = routeReservations
    .filter((r) => r.status === 'active' && r.expiresAt <= now)
    .map((r) => r.id);
  const releasedReservations = routeReservations
    .filter((r) => r.status === 'released')
    .map((r) => r.id);

  const outstandingObligations = routeReservations
    .filter((r) => r.status === 'active' && r.expiresAt > now)
    .reduce((sum, r) => sum + r.amount, 0);

  const reservedCapacity = routeReservations
    .filter((r) => r.status === 'active' && r.expiresAt > now)
    .reduce((sum, r) => sum + r.amount, 0);

  const withdrawableCapacity = Math.max(0, availableCapacity - outstandingObligations);
  const withdrawalAllowed = withdrawalAmount <= withdrawableCapacity;
  const reserveHealthy = availableCapacity >= outstandingObligations;

  return {
    routeId: route.id,
    scenario: `domain:${failedDomain}`,
    availableCapacity,
    fillable: availableCapacity >= route.requiredCapacity && reserveHealthy,
    failedProviders,
    outstandingObligations,
    reservedCapacity,
    withdrawableCapacity,
    expiredReservations,
    releasedReservations,
    withdrawalAllowed,
    reserveHealthy,
  };
}

function unreservedCapacity(availableCapacity: number) {
  return {
    outstandingObligations: 0,
    reservedCapacity: 0,
    withdrawableCapacity: availableCapacity,
    expiredReservations: [],
    releasedReservations: [],
    withdrawalAllowed: true,
    reserveHealthy: true,
  };
}

export function simulateProviderTimeout(
  route: Route,
  timedOutProviderIds: string[],
  budget: TimeoutBudget = DEFAULT_TIMEOUT_BUDGET,
): SimulationResult {
  const timedOut = new Set(timedOutProviderIds);
  const failedProviders = route.providers.filter((p) => timedOut.has(p.id)).map((p) => p.id);
  const availableCapacity = route.providers
    .filter((p) => !timedOut.has(p.id) && p.healthy)
    .reduce((sum, p) => sum + p.capacity, 0);
  const bounded = budget.perProviderTimeoutMs > 0 && budget.totalBudgetMs >= budget.perProviderTimeoutMs;
  return {
    routeId: route.id,
    scenario: `timeout:${bounded ? 'bounded' : 'unbounded'}`,
    availableCapacity,
    ...unreservedCapacity(availableCapacity),
    fillable: bounded && availableCapacity >= route.requiredCapacity,
    failedProviders,
  };
}

export function simulateMalformedResponse(route: Route, malformedProviderIds: string[]): SimulationResult {
  const malformed = new Set(malformedProviderIds);
  const failedProviders = route.providers.filter((p) => malformed.has(p.id)).map((p) => p.id);
  const availableCapacity = route.providers
    .filter((p) => !malformed.has(p.id) && p.healthy)
    .reduce((sum, p) => sum + p.capacity, 0);
  return {
    routeId: route.id,
    scenario: 'malformed-response',
    availableCapacity,
    ...unreservedCapacity(availableCapacity),
    fillable: availableCapacity >= route.requiredCapacity,
    failedProviders,
  };
}

export function simulateLowLiquidity(route: Route, observedCapacity: number): SimulationResult {
  const availableCapacity = Math.max(0, Math.min(observedCapacity, route.providers
    .filter((p) => p.healthy)
    .reduce((sum, p) => sum + p.capacity, 0)));
  return {
    routeId: route.id,
    scenario: 'low-liquidity',
    availableCapacity,
    ...unreservedCapacity(availableCapacity),
    fillable: availableCapacity >= route.requiredCapacity,
    failedProviders: [],
  };
}

export function simulateRevertedExecution(route: Route, revertedProviderIds: string[]): SimulationResult {
  const reverted = new Set(revertedProviderIds);
  const failedProviders = route.providers.filter((p) => reverted.has(p.id)).map((p) => p.id);
  const availableCapacity = route.providers
    .filter((p) => !reverted.has(p.id) && p.healthy)
    .reduce((sum, p) => sum + p.capacity, 0);
  return {
    routeId: route.id,
    scenario: 'reverted-execution',
    availableCapacity,
    ...unreservedCapacity(availableCapacity),
    fillable: false,
    failedProviders,
  };
}

export function routeEnablementAllowed(results: SimulationResult[]): boolean {
  return results.every((r) => r.fillable && r.reserveHealthy);
}

export function canWithdraw(result: SimulationResult, amount: number): boolean {
  return amount >= 0 && amount <= result.withdrawableCapacity;
}

export function expireReservations(reservations: Reservation[], now: number): Reservation[] {
  return reservations.map((r) =>
    r.status === 'active' && r.expiresAt <= now ? { ...r, status: 'expired' as ReservationStatus } : r,
  );
}

export function selectBoundedFallback(
  primaryRouteId: string,
  candidates: FallbackCandidate[],
  budget: TimeoutBudget = DEFAULT_TIMEOUT_BUDGET,
): FallbackDecision {
  const bounded = budget.perProviderTimeoutMs > 0 && budget.totalBudgetMs >= budget.perProviderTimeoutMs;
  const rejectedRouteIds: string[] = [];
  const evaluated: FallbackCandidate[] = [];

  for (const candidate of candidates) {
    const reasons: string[] = [];
    if (candidate.routeId === primaryRouteId) {
      reasons.push('primary-route');
    }
    if (!candidate.registryValid) {
      reasons.push('registry-validation-failed');
    }
    if (!candidate.preflightValid) {
      reasons.push('preflight-validation-failed');
    }
    if (!candidate.fillable) {
      reasons.push('insufficient-capacity');
    }
    if (!bounded) {
      reasons.push('timeout-budget-unbounded');
    }
    const accepted = reasons.length === 0;
    evaluated.push({ ...candidate, reasons });
    if (!accepted) {
      rejectedRouteIds.push(candidate.routeId);
    }
  }

  const selected = bounded
    ? evaluated.find((c) => c.reasons.length === 0) ?? null
    : null;

  return {
    selectedRouteId: selected ? selected.routeId : null,
    candidates: evaluated,
    rejectedRouteIds,
    bounded,
  };
}

export function summarizeProviderFailures(failures: ProviderFailure[]): Record<FailureMode, number> {
  const summary: Record<FailureMode, number> = {
    domain: 0,
    timeout: 0,
    malformed: 0,
    'low-liquidity': 0,
    reverted: 0,
  };
  for (const failure of failures) {
    summary[failure.mode] += 1;
  }
  return summary;
}

export function releaseReservation(reservations: Reservation[], reservationId: string): Reservation[] {
  return reservations.map((r) =>
    r.id === reservationId && r.status === 'active' ? { ...r, status: 'released' as ReservationStatus } : r,
  );
}
