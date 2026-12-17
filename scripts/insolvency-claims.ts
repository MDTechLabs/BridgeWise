export type Claim = {
  id: string;
  class: 'user_finalized' | 'user_inflight' | 'protocol_fee' | 'operator';
  amount: bigint;
  /**
   * Optional reservation expiry (unix seconds). A claim whose reservation has
   * expired is released back to the pool and is not paid out from reserves.
   * Claims without an expiry are treated as non-expiring.
   */
  expiresAt?: number;
  /**
   * Optional reservation release flag. When true the reservation has already
   * been released (e.g. cancelled/refunded) and must not be paid out.
   */
  released?: boolean;
};
export type Payout = { id: string; amount: bigint };

const priority: Record<Claim['class'], number> = {
  user_finalized: 1,
  user_inflight: 2,
  protocol_fee: 3,
  operator: 4,
};

export type DistributionOptions = {
  /** Current unix time in seconds used to evaluate reservation expiry. */
  now?: number;
};

export type DistributionResult = {
  payouts: Payout[];
  /** Total amount paid out across all classes. */
  paid: bigint;
  /** Amount left unallocated after all eligible claims were paid. */
  remaining: bigint;
  /** Claims skipped because their reservation expired or was released. */
  skipped: { id: string; class: Claim['class']; amount: bigint; reason: 'expired' | 'released' }[];
};

function isExpired(claim: Claim, now: number): boolean {
  return claim.expiresAt !== undefined && claim.expiresAt <= now;
}

/**
 * Distribute available liquidity across claims in priority order while
 * respecting reservation expiry and release rules.
 *
 * Rules:
 * - Claims are paid in priority order: user_finalized, user_inflight,
 *   protocol_fee, operator.
 * - Released claims are never paid out.
 * - Expired claims are released and never paid out from reserves.
 * - Reserves backing pending (non-expired, non-released) obligations are never
 *   consumed by lower-priority claims: each class is accounted separately and
 *   a claim only receives funds that remain after higher-priority eligible
 *   claims are satisfied.
 * - Negative or zero claim amounts are ignored.
 */
export function distributeClaims(
  claims: Claim[],
  available: bigint,
  options: DistributionOptions = {},
): DistributionResult {
  if (available < 0n) throw new Error('available must be non-negative');
  const now = options.now ?? Math.floor(Date.now() / 1000);

  const skipped: DistributionResult['skipped'] = [];
  const eligible: Claim[] = [];

  for (const claim of claims) {
    if (claim.amount <= 0n) continue;
    if (claim.released) {
      skipped.push({ id: claim.id, class: claim.class, amount: claim.amount, reason: 'released' });
      continue;
    }
    if (isExpired(claim, now)) {
      skipped.push({ id: claim.id, class: claim.class, amount: claim.amount, reason: 'expired' });
      continue;
    }
    eligible.push(claim);
  }

  const sorted = [...eligible].sort((a, b) => priority[a.class] - priority[b.class]);

  let remaining = available;
  const payouts: Payout[] = [];

  for (const c of sorted) {
    const amount = c.amount < remaining ? c.amount : remaining;
    remaining -= amount;
    payouts.push({ id: c.id, amount });
  }

  const paid = available - remaining;
  return { payouts, paid, remaining, skipped };
}

/**
 * Convenience wrapper preserving the original return shape while applying the
 * reservation expiry/release rules.
 */
export function distributeClaimsPayouts(
  claims: Claim[],
  available: bigint,
  options: DistributionOptions = {},
): Payout[] {
  return distributeClaims(claims, available, options).payouts;
}