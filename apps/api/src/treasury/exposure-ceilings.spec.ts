import { ExposureCeilingError, ExposureTracker, Route, routeAssetKey } from './exposure-ceilings';

const ethToStellar: Route = { source: 'ethereum', destination: 'stellar' };
const polyToStellar: Route = { source: 'polygon', destination: 'stellar' };

describe('exposure ceilings (#1607)', () => {
  const tracker = () =>
    new ExposureTracker({
      perAsset: { USDC: 1_000n },
      perRoute: { [routeAssetKey(ethToStellar, 'USDC')]: 600n },
    });

  it('refuses a transfer that would pass the asset ceiling, across routes', () => {
    const t = tracker();
    t.open('a', ethToStellar, 'USDC', 500n);
    t.open('b', polyToStellar, 'USDC', 400n);
    expect(t.assetExposure('USDC')).toBe(900n);
    expect(() => t.open('c', polyToStellar, 'USDC', 101n)).toThrow(ExposureCeilingError);
    t.open('c', polyToStellar, 'USDC', 100n);
    expect(t.assetExposure('USDC')).toBe(1_000n);
  });

  it('refuses a transfer that would pass a route ceiling even when the asset has room', () => {
    const t = tracker();
    t.open('a', ethToStellar, 'USDC', 500n);
    try {
      t.open('b', ethToStellar, 'USDC', 101n);
      throw new Error('expected a ceiling error');
    } catch (e) {
      expect(e).toBeInstanceOf(ExposureCeilingError);
      expect((e as ExposureCeilingError).scope).toBe('route');
    }
    expect(t.routeExposure(ethToStellar, 'USDC')).toBe(500n);
    // other routes are unaffected by that route's ceiling
    t.open('c', polyToStellar, 'USDC', 500n);
  });

  it('refuses an asset with no configured ceiling', () => {
    expect(() => tracker().open('a', ethToStellar, 'DAI', 1n)).toThrow('no exposure ceiling configured for DAI');
  });

  it('is idempotent per transfer id and rejects a conflicting reuse', () => {
    const t = tracker();
    t.open('a', ethToStellar, 'USDC', 300n);
    t.open('a', ethToStellar, 'USDC', 300n);
    expect(t.assetExposure('USDC')).toBe(300n);
    expect(() => t.open('a', ethToStellar, 'USDC', 301n)).toThrow('already exists with different parameters');
    expect(() => t.open('a', polyToStellar, 'USDC', 300n)).toThrow('already exists with different parameters');
  });

  it('frees exposure when a transfer closes, once', () => {
    const t = tracker();
    t.open('a', ethToStellar, 'USDC', 600n);
    expect(t.close('a')).toBe(true);
    expect(t.close('a')).toBe(false);
    expect(t.close('missing')).toBe(false);
    expect(t.assetExposure('USDC')).toBe(0n);
    t.open('b', ethToStellar, 'USDC', 600n);
    expect(() => t.open('a', ethToStellar, 'USDC', 600n)).toThrow('already closed');
  });

  it('rejects non-positive amounts', () => {
    expect(() => tracker().open('a', ethToStellar, 'USDC', 0n)).toThrow('must be positive');
    expect(() => tracker().open('a', ethToStellar, 'USDC', -5n)).toThrow('must be positive');
  });
});
