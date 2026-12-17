export interface ReservationRecord {
  id: string;
  amount: bigint;
  createdAt: number;
  expiresAt: number;
  released: boolean;
  releasedAt?: number;
  releaseReason?: 'expired' | 'settled' | 'cancelled';
}

export interface ReservationState {
  active: ReservationRecord[];
  expired: ReservationRecord[];
  released: ReservationRecord[];
  totalActive: bigint;
  totalExpired: bigint;
  totalReleased: bigint;
}

export interface TreasurySnapshot {
  timestamp: number;
  reservations: ReservationState;
  lpClaims: bigint;
  protocolFees: bigint;
  treasuryBalance: bigint;
  totalPoolBalance: bigint;
  availableLiquidity: bigint;
  utilization: number;
  healthy: boolean;
  alerts: string[];
}

export interface TreasurySnapshotSource {
  getReservations(): ReservationRecord[];
  getLpClaims(): bigint;
  getProtocolFees(): bigint;
  getTreasuryBalance(): bigint;
  getTotalPoolBalance(): bigint;
  now?: () => number;
}

const DEFAULT_UTILIZATION_WARNING_THRESHOLD = 0.8;
const DEFAULT_UTILIZATION_CRITICAL_THRESHOLD = 0.95;

function classifyReservations(
  records: ReservationRecord[],
  now: number,
): ReservationState {
  const active: ReservationRecord[] = [];
  const expired: ReservationRecord[] = [];
  const released: ReservationRecord[] = [];
  let totalActive = 0n;
  let totalExpired = 0n;
  let totalReleased = 0n;

  for (const record of records) {
    if (record.released) {
      released.push(record);
      totalReleased += record.amount;
      continue;
    }
    if (record.expiresAt <= now) {
      expired.push(record);
      totalExpired += record.amount;
      continue;
    }
    active.push(record);
    totalActive += record.amount;
  }

  return {
    active,
    expired,
    released,
    totalActive,
    totalExpired,
    totalReleased,
  };
}

export function takeTreasurySnapshot(
  source: TreasurySnapshotSource,
): TreasurySnapshot {
  const now = source.now ? source.now() : Date.now();
  const reservations = classifyReservations(source.getReservations(), now);
  const lpClaims = source.getLpClaims();
  const protocolFees = source.getProtocolFees();
  const treasuryBalance = source.getTreasuryBalance();
  const totalPoolBalance = source.getTotalPoolBalance();

  // Outstanding obligations include active reservations, expired-but-unreleased
  // reservations (still reserved until explicitly released), and LP claims.
  const outstandingReservations =
    reservations.totalActive + reservations.totalExpired;
  const outstandingObligations = outstandingReservations + lpClaims;

  const availableLiquidity =
    totalPoolBalance > outstandingObligations
      ? totalPoolBalance - outstandingObligations
      : 0n;

  const utilization =
    totalPoolBalance > 0n
      ? Number(outstandingObligations) / Number(totalPoolBalance)
      : 0;

  const alerts: string[] = [];

  if (totalPoolBalance < outstandingObligations) {
    alerts.push(
      'UNHEALTHY_RESERVE: total pool balance is below outstanding obligations',
    );
  }

  if (reservations.totalExpired > 0n) {
    alerts.push(
      `EXPIRED_RESERVATIONS: ${reservations.expired.length} reservation(s) past expiry awaiting release`,
    );
  }

  if (utilization >= DEFAULT_UTILIZATION_CRITICAL_THRESHOLD) {
    alerts.push(
      `CRITICAL_UTILIZATION: utilization at ${(utilization * 100).toFixed(2)}%`,
    );
  } else if (utilization >= DEFAULT_UTILIZATION_WARNING_THRESHOLD) {
    alerts.push(
      `HIGH_UTILIZATION: utilization at ${(utilization * 100).toFixed(2)}%`,
    );
  }

  if (availableLiquidity === 0n && outstandingObligations > 0n) {
    alerts.push('NO_AVAILABLE_LIQUIDITY: no liquidity available for new transfers');
  }

  const healthy =
    totalPoolBalance >= outstandingObligations &&
    utilization < DEFAULT_UTILIZATION_CRITICAL_THRESHOLD;

  return {
    timestamp: now,
    reservations,
    lpClaims,
    protocolFees,
    treasuryBalance,
    totalPoolBalance,
    availableLiquidity,
    utilization,
    healthy,
    alerts,
  };
}