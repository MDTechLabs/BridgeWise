import { SourceChainRateLimiter } from '../source-chain-rate-limiter';

describe('SourceChainRateLimiter (#1621)', () => {
  it('enforces per-source-chain submission limits independently across chains', () => {
    let nowMs = 1_700_000_000_000;
    const limiter = new SourceChainRateLimiter(
      [
        {
          sourceChainId: 'ethereum',
          enabled: true,
          windowMs: 60_000,
          maxSubmissionsPerWindow: 2,
          minIntervalMs: 5_000,
          maxVolumePerWindow: 1_000n,
        },
        {
          sourceChainId: 'stellar',
          enabled: true,
          windowMs: 60_000,
          maxSubmissionsPerWindow: 1,
        },
      ],
      () => nowMs,
    );

    // First ethereum submission succeeds
    const r1 = limiter.tryConsume('ethereum', 400n);
    expect(r1.allowed).toBe(true);
    expect(r1.currentCount).toBe(1);
    expect(r1.remainingSubmissions).toBe(1);

    // Cooldown rejects immediate second submission without mutating counters
    const cooldownRes = limiter.tryConsume('ethereum', 100n);
    expect(cooldownRes.allowed).toBe(false);
    expect(cooldownRes.rejectionCode).toBe('COOLDOWN_ACTIVE');
    expect(cooldownRes.retryAfterMs).toBe(5_000);
    expect(limiter.getSnapshot('ethereum')?.submissionCount).toBe(1);

    // Advance past cooldown -> volume overflow rejected without mutating counters
    nowMs += 5_000;
    const volRes = limiter.tryConsume('ethereum', 700n);
    expect(volRes.allowed).toBe(false);
    expect(volRes.rejectionCode).toBe('VOLUME_LIMIT_EXCEEDED');
    expect(limiter.getSnapshot('ethereum')?.submissionCount).toBe(1);
    expect(limiter.getSnapshot('ethereum')?.volumeUsed).toBe(400n);

    // Valid second ethereum submission hits window cap
    const r2 = limiter.tryConsume('ethereum', 600n);
    expect(r2.allowed).toBe(true);
    expect(r2.remainingSubmissions).toBe(0);

    // Third ethereum submission in same window rejected
    nowMs += 5_000;
    const r3 = limiter.tryConsume('ethereum', 1n);
    expect(r3.allowed).toBe(false);
    expect(r3.rejectionCode).toBe('SUBMISSION_LIMIT_EXCEEDED');

    // Stellar chain is isolated and still allowed
    const stellarRes = limiter.tryConsume('stellar', 500n);
    expect(stellarRes.allowed).toBe(true);

    // Advancing into next window resets ethereum quota
    nowMs += 60_000;
    const nextWindowRes = limiter.tryConsume('ethereum', 200n);
    expect(nextWindowRes.allowed).toBe(true);
    expect(nextWindowRes.currentCount).toBe(1);
  });

  it('rejects unconfigured, disabled, and negative-amount submissions', () => {
    const limiter = new SourceChainRateLimiter([
      {
        sourceChainId: 'polygon',
        enabled: false,
        windowMs: 60_000,
        maxSubmissionsPerWindow: 5,
      },
      {
        sourceChainId: 'base',
        enabled: true,
        windowMs: 60_000,
        maxSubmissionsPerWindow: 5,
      },
    ]);

    expect(limiter.tryConsume('unknown-chain').rejectionCode).toBe(
      'CHAIN_NOT_CONFIGURED',
    );
    expect(limiter.tryConsume('polygon').rejectionCode).toBe('CHAIN_DISABLED');
    expect(limiter.tryConsume('base', -1n).rejectionCode).toBe(
      'INVALID_AMOUNT',
    );
  });
});
