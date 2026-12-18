import { LiquidityGate } from './liquidity-gate';
import { InsufficientLiquidityError, LiquidityReservations, PoolKey, poolKey } from './liquidity-reservation';

const eth: PoolKey = { chain: 'ethereum', asset: 'USDC' };
const stellar: PoolKey = { chain: 'stellar', asset: 'USDC' };

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('liquidity gate (#1608)', () => {
  const setup = (reads: { count: number } = { count: 0 }) => {
    const book = new LiquidityReservations(new Map(), () => 1_000);
    const gate = new LiquidityGate(book, async (pool) => {
      reads.count += 1;
      // a slow balance read: without the gate, every caller would see the full balance
      await tick();
      return pool.chain === 'ethereum' ? 1_000n : 500n;
    });
    return { book, gate };
  };

  it('never reserves more than the pool holds when many transfers arrive at once', async () => {
    const { book, gate } = setup();
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => gate.reserve(`t${i}`, eth, 300n, 60_000)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(3);
    expect(failed).toHaveLength(7);
    expect(failed.every((r) => r.reason instanceof InsufficientLiquidityError)).toBe(true);
    expect(book.reserved(eth)).toBe(900n);
    expect(book.available(eth)).toBe(100n);
  });

  it('admits transfers in arrival order', async () => {
    const { gate } = setup();
    const results = await Promise.allSettled([
      gate.reserve('first', eth, 800n, 60_000),
      gate.reserve('second', eth, 300n, 60_000),
      gate.reserve('third', eth, 200n, 60_000),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });

  it('is idempotent for a repeated reservation id, even when repeated concurrently', async () => {
    const { book, gate } = setup();
    await Promise.all([gate.reserve('same', eth, 600n, 60_000), gate.reserve('same', eth, 600n, 60_000)]);
    expect(book.reserved(eth)).toBe(600n);
  });

  it('keeps a failure from blocking the transfers queued behind it', async () => {
    const { book, gate } = setup();
    const results = await Promise.allSettled([
      gate.reserve('big', eth, 5_000n, 60_000),
      gate.reserve('small', eth, 100n, 60_000),
    ]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
    expect(book.reserved(eth)).toBe(100n);
  });

  it('does not make one pool wait for another', async () => {
    const { book, gate } = setup();
    await Promise.all([gate.reserve('a', eth, 1_000n, 60_000), gate.reserve('b', stellar, 500n, 60_000)]);
    expect(book.available(eth)).toBe(0n);
    expect(book.available(stellar)).toBe(0n);
  });

  it('reads the balance again for each reservation, so a falling balance is respected', async () => {
    const reads = { count: 0 };
    const book = new LiquidityReservations(new Map(), () => 1_000);
    let balance = 1_000n;
    const gate = new LiquidityGate(book, async () => balance);
    await gate.reserve('a', eth, 400n, 60_000);
    balance = 500n; // funds left the pool for another reason
    await expect(gate.reserve('b', eth, 200n, 60_000)).rejects.toBeInstanceOf(InsufficientLiquidityError);
    expect(reads.count).toBe(0);
    expect(book.total(eth)).toBe(500n);
    expect(poolKey(eth)).toBe('ethereum:USDC');
  });

  it('refuses a negative balance reading', async () => {
    const book = new LiquidityReservations(new Map(), () => 1_000);
    const gate = new LiquidityGate(book, async () => -1n);
    await expect(gate.reserve('a', eth, 1n, 1_000)).rejects.toThrow('must not be negative');
  });
});
