import { AdminActionReplayGuard } from './admin-action-replay-guard';
import {
  AdminActionEnvelope,
  AdminSecurityError,
} from './admin-security.types';
import { ADMIN, clock } from './test-fixtures';
import { PrivilegedActionAuditLog } from '../../audit/privileged/privileged-action-audit-log';

const DOMAIN = '8453:0xbridge';

function setup() {
  const c = clock();
  const audit = new PrivilegedActionAuditLog({ now: c.now });
  const guard = new AdminActionReplayGuard({
    domain: DOMAIN,
    now: c.now,
    audit,
    maxTtlMs: 60_000,
  });
  const env = (
    over: Partial<AdminActionEnvelope> = {},
  ): AdminActionEnvelope => ({
    domain: DOMAIN,
    actor: ADMIN,
    action: 'setFee',
    target: '0xfees',
    params: { feeBps: 25 },
    nonce: guard.nextNonce(over.actor ?? ADMIN),
    expiresAt: c.now() + 30_000,
    ...over,
  });
  return { c, guard, env, audit };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return (e as AdminSecurityError).code;
  }
  return undefined;
}

describe('AdminActionReplayGuard', () => {
  it('executes an action once and advances the nonce', () => {
    const { guard, env } = setup();
    const handler = jest.fn(() => 'ok');
    const res = guard.execute(env(), handler);
    expect(res.status).toBe('EXECUTED');
    expect(res.result).toBe('ok');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(guard.nextNonce(ADMIN)).toBe(1);
  });

  it('rejects an exact replay without re-running the handler', () => {
    const { guard, env } = setup();
    const e = env();
    const handler = jest.fn(() => 'ok');
    guard.execute(e, handler);
    expect(codeOf(() => guard.execute(e, handler))).toBe('REPLAY');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('returns the first result for an idempotent retry', () => {
    const { guard, env } = setup();
    const e = env({ idempotencyKey: 'req-1' });
    const handler = jest.fn(() => ({ id: 7 }));
    const first = guard.execute(e, handler);
    const retry = guard.execute({ ...e }, handler);
    expect(retry.status).toBe('DUPLICATE');
    expect(retry.result).toEqual(first.result);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rejects an idempotency key reused for a different payload', () => {
    const { guard, env } = setup();
    guard.execute(env({ idempotencyKey: 'req-1' }), () => 1);
    expect(
      codeOf(() =>
        guard.execute(
          env({ idempotencyKey: 'req-1', params: { feeBps: 99 } }),
          () => 2,
        ),
      ),
    ).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('digest is independent of key order but bound to every field', () => {
    const { guard, env } = setup();
    const a = env({ params: { a: 1, b: 2 } });
    const b = { ...a, params: { b: 2, a: 1 } };
    expect(guard.digest(a)).toBe(guard.digest(b));
    expect(guard.digest(a)).not.toBe(
      guard.digest({ ...a, domain: '1:0xbridge' }),
    );
    expect(guard.digest(a)).not.toBe(
      guard.digest({ ...a, nonce: a.nonce + 1 }),
    );
  });

  it('rejects envelopes for another domain (cross-deployment replay)', () => {
    const { guard, env } = setup();
    expect(
      codeOf(() => guard.execute(env({ domain: '1:0xbridge' }), () => 1)),
    ).toBe('DOMAIN_MISMATCH');
  });

  it('enforces strict sequential nonces', () => {
    const { guard, env } = setup();
    expect(codeOf(() => guard.execute(env({ nonce: 1 }), () => 1))).toBe(
      'NONCE_MISMATCH',
    );
    guard.execute(env({ nonce: 0 }), () => 1);
    expect(
      codeOf(() =>
        guard.execute(env({ nonce: 0, params: { feeBps: 10 } }), () => 1),
      ),
    ).toBe('NONCE_MISMATCH');
  });

  it('rejects expired and over-long envelopes', () => {
    const { guard, env, c } = setup();
    const e = env();
    c.advance(31_000);
    expect(codeOf(() => guard.execute(e, () => 1))).toBe('EXPIRED');
    expect(
      codeOf(() =>
        guard.execute(env({ expiresAt: c.now() + 10 * 60_000 }), () => 1),
      ),
    ).toBe('TTL_TOO_LONG');
  });

  it('does not consume the nonce when the handler fails, so it can be retried', () => {
    const { guard, env } = setup();
    const e = env();
    expect(() =>
      guard.execute(e, () => {
        throw new Error('rpc down');
      }),
    ).toThrow('rpc down');
    expect(guard.nextNonce(ADMIN)).toBe(0);
    expect(guard.execute(e, () => 'ok').status).toBe('EXECUTED');
  });

  it('blocks re-entrant execution of the same action', () => {
    const { guard, env } = setup();
    const e = env();
    let inner: string | undefined;
    guard.execute(e, () => {
      inner = codeOf(() => guard.execute(e, () => 1));
      return 1;
    });
    expect(inner).toBe('IN_PROGRESS');
  });

  it('audits attempts, successes and denials with the digest as correlation id', () => {
    const { guard, env, audit } = setup();
    const e = env();
    const { digest } = guard.execute(e, () => 1);
    expect(() => guard.execute(e, () => 1)).toThrow();
    const entries = audit
      .exportEntries()
      .filter((x) => x.correlationId === digest);
    expect(entries.map((x) => x.outcome)).toEqual([
      'attempted',
      'success',
      'denied',
    ]);
  });
});
