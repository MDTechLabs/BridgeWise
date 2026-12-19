export interface Route {
  source: string;
  destination: string;
}

export const routeKey = (route: Route): string => `${route.source}->${route.destination}`;
export const routeAssetKey = (route: Route, asset: string): string => `${routeKey(route)}:${asset}`;

export interface ExposureLimits {
  /** Ceiling on open transfers of one asset across all routes. Required: an asset without one is refused. */
  perAsset: Readonly<Record<string, bigint>>;
  /** Optional ceiling per route and asset, keyed by `routeAssetKey`. It can only tighten the asset ceiling. */
  perRoute?: Readonly<Record<string, bigint>>;
}

export class ExposureCeilingError extends Error {
  constructor(
    readonly scope: 'asset' | 'route' | 'no_ceiling',
    readonly key: string,
    readonly ceiling: bigint,
    readonly current: bigint,
    readonly requested: bigint,
  ) {
    super(
      scope === 'no_ceiling'
        ? `no exposure ceiling configured for ${key}`
        : `${scope} exposure ceiling for ${key} exceeded: ceiling ${ceiling}, open ${current}, requested ${requested}`,
    );
    this.name = 'ExposureCeilingError';
  }
}

interface OpenTransfer {
  route: Route;
  asset: string;
  amount: bigint;
  open: boolean;
}

/**
 * Tracks the value of transfers that are open (accepted but not yet settled, refunded or failed)
 * against per-asset and per-route ceilings. Invariant: for every asset, open exposure <= its ceiling.
 */
export class ExposureTracker {
  private readonly transfers = new Map<string, OpenTransfer>();

  constructor(private readonly limits: ExposureLimits) {}

  assetExposure(asset: string): bigint {
    let sum = 0n;
    for (const t of this.transfers.values()) if (t.open && t.asset === asset) sum += t.amount;
    return sum;
  }

  routeExposure(route: Route, asset: string): bigint {
    let sum = 0n;
    for (const t of this.transfers.values()) {
      if (t.open && t.asset === asset && routeKey(t.route) === routeKey(route)) sum += t.amount;
    }
    return sum;
  }

  /** Idempotent per transfer id: repeating the same call is a no-op, a different one throws. */
  open(id: string, route: Route, asset: string, amount: bigint): void {
    if (amount <= 0n) throw new Error('transfer amount must be positive');
    const existing = this.transfers.get(id);
    if (existing) {
      if (existing.asset !== asset || existing.amount !== amount || routeKey(existing.route) !== routeKey(route)) {
        throw new Error(`transfer ${id} already exists with different parameters`);
      }
      if (!existing.open) throw new Error(`transfer ${id} is already closed`);
      return;
    }

    const assetCeiling = this.limits.perAsset[asset];
    if (assetCeiling === undefined) throw new ExposureCeilingError('no_ceiling', asset, 0n, 0n, amount);
    const assetOpen = this.assetExposure(asset);
    if (assetOpen + amount > assetCeiling) {
      throw new ExposureCeilingError('asset', asset, assetCeiling, assetOpen, amount);
    }
    const key = routeAssetKey(route, asset);
    const routeCeiling = this.limits.perRoute?.[key];
    if (routeCeiling !== undefined) {
      const routeOpen = this.routeExposure(route, asset);
      if (routeOpen + amount > routeCeiling) {
        throw new ExposureCeilingError('route', key, routeCeiling, routeOpen, amount);
      }
    }
    this.transfers.set(id, { route, asset, amount, open: true });
  }

  /** Frees the exposure of a settled, refunded or failed transfer. Returns false if it was not open. */
  close(id: string): boolean {
    const t = this.transfers.get(id);
    if (!t || !t.open) return false;
    t.open = false;
    return true;
  }
}
