export type ExposureConfig = { globalCap: bigint; chainCap: bigint; inflightCap: bigint };
export type ExposureState = { global: bigint; chain: bigint; inflight: bigint };

export type Reservation = {
  amount: bigint;
  expiresAt: number;
  released?: boolean;
  chain?: string;
};

export type Obligation = {
  amount: bigint;
  chain?: string;
};

export type ExposureInputs = {
  state: ExposureState;
  reservations?: readonly Reservation[];
  obligations?: readonly Obligation[];
  now?: number;
  chain?: string;
};

export type ExposureBreakdown = {
  global: bigint;
  chain: bigint;
  inflight: bigint;
  reservedGlobal: bigint;
  reservedChain: bigint;
  reservedInflight: bigint;
  obligatedGlobal: bigint;
  obligatedChain: bigint;
  obligatedInflight: bigint;
};

export type ExposureCheckResult =
  | { ok: true; reason: 'ok'; breakdown: ExposureBreakdown }
  | {
      ok: false;
      reason: 'invalid_amount' | 'global_cap' | 'chain_cap' | 'inflight_cap';
      breakdown: ExposureBreakdown;
    };

function isActiveReservation(reservation: Reservation, now: number): boolean {
  if (reservation.released) return false;
  if (reservation.amount <= 0n) return false;
  if (reservation.expiresAt <= now) return false;
  return true;
}

function matchesChain(itemChain: string | undefined, chain: string | undefined): boolean {
  if (chain === undefined) return true;
  return itemChain === undefined || itemChain === chain;
}

export function computeExposureBreakdown(inputs: ExposureInputs): ExposureBreakdown {
  const { state, reservations = [], obligations = [], now = Date.now(), chain } = inputs;

  let reservedGlobal = 0n;
  let reservedChain = 0n;
  let reservedInflight = 0n;

  for (const reservation of reservations) {
    if (!isActiveReservation(reservation, now)) continue;
    reservedGlobal += reservation.amount;
    reservedInflight += reservation.amount;
    if (matchesChain(reservation.chain, chain)) {
      reservedChain += reservation.amount;
    }
  }

  let obligatedGlobal = 0n;
  let obligatedChain = 0n;
  let obligatedInflight = 0n;

  for (const obligation of obligations) {
    if (obligation.amount <= 0n) continue;
    obligatedGlobal += obligation.amount;
    obligatedInflight += obligation.amount;
    if (matchesChain(obligation.chain, chain)) {
      obligatedChain += obligation.amount;
    }
  }

  return {
    global: state.global + reservedGlobal + obligatedGlobal,
    chain: state.chain + reservedChain + obligatedChain,
    inflight: state.inflight + reservedInflight + obligatedInflight,
    reservedGlobal,
    reservedChain,
    reservedInflight,
    obligatedGlobal,
    obligatedChain,
    obligatedInflight,
  };
}

export function canAcceptExposure(
  state: ExposureState,
  cfg: ExposureConfig,
  amount: bigint,
  extras: Omit<ExposureInputs, 'state'> = {},
): ExposureCheckResult {
  const breakdown = computeExposureBreakdown({ ...extras, state });

  if (amount < 0n) return { ok: false, reason: 'invalid_amount', breakdown };
  if (breakdown.global + amount > cfg.globalCap) return { ok: false, reason: 'global_cap', breakdown };
  if (breakdown.chain + amount > cfg.chainCap) return { ok: false, reason: 'chain_cap', breakdown };
  if (breakdown.inflight + amount > cfg.inflightCap) return { ok: false, reason: 'inflight_cap', breakdown };
  return { ok: true, reason: 'ok', breakdown };
}

export function canWithdrawLiquidity(
  state: ExposureState,
  cfg: ExposureConfig,
  amount: bigint,
  extras: Omit<ExposureInputs, 'state'> = {},
): ExposureCheckResult {
  const breakdown = computeExposureBreakdown({ ...extras, state });

  if (amount < 0n) return { ok: false, reason: 'invalid_amount', breakdown };
  if (amount > state.global) return { ok: false, reason: 'global_cap', breakdown };
  if (breakdown.global - amount > cfg.globalCap) return { ok: false, reason: 'global_cap', breakdown };
  if (breakdown.chain - amount > cfg.chainCap) return { ok: false, reason: 'chain_cap', breakdown };
  if (breakdown.inflight - amount > cfg.inflightCap) return { ok: false, reason: 'inflight_cap', breakdown };
  return { ok: true, reason: 'ok', breakdown };
}

export function isExposureHealthy(
  state: ExposureState,
  cfg: ExposureConfig,
  extras: Omit<ExposureInputs, 'state'> = {},
): { healthy: boolean; utilization: { global: number; chain: number; inflight: number } } {
  const breakdown = computeExposureBreakdown({ ...extras, state });
  const ratio = (used: bigint, cap: bigint): number => {
    if (cap <= 0n) return used > 0n ? Infinity : 0;
    return Number(used) / Number(cap);
  };
  const utilization = {
    global: ratio(breakdown.global, cfg.globalCap),
    chain: ratio(breakdown.chain, cfg.chainCap),
    inflight: ratio(breakdown.inflight, cfg.inflightCap),
  };
  const healthy =
    breakdown.global <= cfg.globalCap &&
    breakdown.chain <= cfg.chainCap &&
    breakdown.inflight <= cfg.inflightCap;
  return { healthy, utilization };
}