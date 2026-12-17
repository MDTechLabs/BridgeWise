export type ReserveSnapshot = {
  asset: string;
  chain: string;
  onchainLiability: bigint;
  attestedReserve: bigint;
  attestationTimestamp: number;
  blockNumber: number;
  /** Optional: liabilities from transfers that are in flight (not yet settled). */
  outstandingTransferObligations?: bigint;
  /** Optional: liquidity currently reserved by active (unexpired) reservations. */
  activeReservations?: bigint;
};

export type AttestationPolicy = {
  maxAgeSeconds: number;
  minCoverageBps: number; // 10000 = 100%
  nowSeconds: number;
  /** Optional: utilization threshold (bps of reserve) above which the pool is flagged unhealthy. */
  maxUtilizationBps?: number;
};

export type AttestationDecision = {
  status: 'ok' | 'unknown' | 'undercollateralized' | 'unhealthy';
  reason: string;
  /** Total obligations backing user liabilities (onchain liability + in-flight transfers + active reservations). */
  totalObligations?: bigint;
  /** Coverage of total obligations by attested reserve, in bps (10000 = 100%). */
  coverageBps?: bigint;
  /** Utilization of attested reserve by total obligations, in bps (10000 = 100%). */
  utilizationBps?: bigint;
};

function nonNegative(value: bigint | undefined): bigint {
  if (value === undefined) return 0n;
  return value < 0n ? 0n : value;
}

export function evaluateReserveAttestation(s: ReserveSnapshot, p: AttestationPolicy): AttestationDecision {
  if (s.attestedReserve < 0n || s.onchainLiability < 0n) return { status: 'unknown', reason: 'invalid_value' };
  if (nonNegative(s.outstandingTransferObligations) < 0n || nonNegative(s.activeReservations) < 0n) {
    return { status: 'unknown', reason: 'invalid_value' };
  }
  if (p.nowSeconds - s.attestationTimestamp > p.maxAgeSeconds) return { status: 'unknown', reason: 'stale_attestation' };

  const outstanding = nonNegative(s.outstandingTransferObligations);
  const reservations = nonNegative(s.activeReservations);
  const totalObligations = s.onchainLiability + outstanding + reservations;

  if (totalObligations === 0n) {
    return { status: 'ok', reason: 'no_liability', totalObligations, coverageBps: 10000n, utilizationBps: 0n };
  }

  const coverageBps = (s.attestedReserve * 10000n) / totalObligations;
  const utilizationBps = (totalObligations * 10000n) / s.attestedReserve;

  if (coverageBps < BigInt(p.minCoverageBps)) {
    return {
      status: 'undercollateralized',
      reason: 'insufficient_reserve',
      totalObligations,
      coverageBps,
      utilizationBps,
    };
  }

  if (p.maxUtilizationBps !== undefined && utilizationBps > BigInt(p.maxUtilizationBps)) {
    return {
      status: 'unhealthy',
      reason: 'utilization_above_threshold',
      totalObligations,
      coverageBps,
      utilizationBps,
    };
  }

  return {
    status: 'ok',
    reason: 'attestation_matches',
    totalObligations,
    coverageBps,
    utilizationBps,
  };
}