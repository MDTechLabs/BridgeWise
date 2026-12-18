import { LiquidityReservations, PoolKey, Reservation, poolKey } from './liquidity-reservation';

/**
 * Serialises reservations per pool. A caller that reads the pool balance, awaits, and then reserves
 * can interleave with another caller doing the same, and both would spend the same liquidity. The
 * gate runs "refresh the balance, then reserve" as one step per pool, in arrival order. Pools do not
 * block each other.
 */
export class LiquidityGate {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly book: LiquidityReservations,
    /** Reads the pool's current spendable total, for example from the chain. Untrusted until checked. */
    private readonly readTotal: (pool: PoolKey) => Promise<bigint>,
  ) {}

  reserve(id: string, pool: PoolKey, amount: bigint, ttlMs: number): Promise<Reservation> {
    return this.serialize(pool, async () => {
      this.book.setTotal(pool, await this.readTotal(pool));
      return this.book.reserve(id, pool, amount, ttlMs);
    });
  }

  private serialize<T>(pool: PoolKey, task: () => Promise<T>): Promise<T> {
    const key = poolKey(pool);
    const previous = this.tails.get(key) ?? Promise.resolve();
    const run = previous.then(task);
    // The queue continues whether this task succeeded or failed.
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return run;
  }
}
