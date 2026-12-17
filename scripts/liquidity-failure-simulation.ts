export type Provider = { id: string; capacity: number; domains: string[]; healthy: boolean };
export type Route = { id: string; requiredCapacity: number; providers: Provider[] };

export type SimulationResult = {
  routeId: string;
  scenario: string;
  availableCapacity: number;
  fillable: boolean;
  failedProviders: string[];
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

export function simulateDomainFailure(route: Route, failedDomain: string): SimulationResult {
  const failedProviders = route.providers.filter((p) => p.domains.includes(failedDomain)).map((p) => p.id);
  const availableCapacity = route.providers
    .filter((p) => !p.domains.includes(failedDomain) && p.healthy)
    .reduce((sum, p) => sum + p.capacity, 0);
  return {
    routeId: route.id,
    scenario: `domain:${failedDomain}`,
    availableCapacity,
    fillable: availableCapacity >= route.requiredCapacity,
    failedProviders,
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
    fillable: false,
    failedProviders,
  };
}

export function routeEnablementAllowed(results: SimulationResult[]): boolean {
  return results.every((r) => r.fillable);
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