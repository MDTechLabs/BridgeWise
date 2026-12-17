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

export function releaseReservation(reservations: Reservation[], reservationId: string): Reservation[] {
  return reservations.map((r) =>
    r.id === reservationId && r.status === 'active' ? { ...r, status: 'released' as ReservationStatus } : r,
  );
}