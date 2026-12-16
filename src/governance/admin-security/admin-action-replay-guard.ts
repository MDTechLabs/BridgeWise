/**
 * File: src/governance/admin-security/admin-action-replay-guard.ts
 *
 * Idempotency and replay protection for administrative actions (#1704).
 *
 * An admin action is described by an {@link AdminActionEnvelope}. Its digest
 * commits to the execution domain, actor, action, target, params, nonce and
 * expiry, so it cannot be replayed on another deployment or altered.
 *
 * Rules enforced before the handler runs:
 * - the envelope's domain must match this guard's domain;
 * - the envelope must not be expired, and its lifetime is capped;
 * - the nonce must be exactly the actor's next nonce (no gaps, no reuse);
 * - a digest that already executed is never executed again:
 *     - same `idempotencyKey` + same digest  -> returns the first result (DUPLICATE)
 *     - otherwise                            -> REPLAY error
 * - an `idempotencyKey` reused with a different payload -> IDEMPOTENCY_CONFLICT;
 * - a digest currently executing cannot start again (IN_PROGRESS).
 *
 * If the handler throws, nothing is consumed: the nonce stays available and
 * the same envelope can be retried.
 */

import {
  AdminActionEnvelope,
  AdminActionExecution,
  AdminSecurityDeps,
  AdminSecurityError,
} from './admin-security.types';
import { canonicalDigest, normaliseAddress } from './canonical';

export interface AdminActionReplayGuardConfig extends AdminSecurityDeps {
  /** Domain this guard executes for, e.g. `"8453:0xBridge..."`. */
  domain: string;
  /** Maximum envelope lifetime from now, default 1h. */
  maxTtlMs?: number;
}

interface ExecutedRecord {
  digest: string;
  idempotencyKey?: string;
  result: unknown;
  executedAt: number;
}

export class AdminActionReplayGuard {
  private readonly domain: string;
  private readonly maxTtlMs: number;
  private readonly now: () => number;
  private readonly deps: AdminSecurityDeps;

  private readonly nextNonces = new Map<string, number>();
  private readonly executed = new Map<string, ExecutedRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly inFlight = new Set<string>();

  constructor(config: AdminActionReplayGuardConfig) {
    if (!config?.domain?.trim()) {
      throw new AdminSecurityError('INVALID_INPUT', 'domain is required');
    }
    this.domain = config.domain.trim();
    this.maxTtlMs = config.maxTtlMs ?? 60 * 60 * 1000;
    this.now = config.now ?? (() => Date.now());
    this.deps = config;
  }

  /** Deterministic digest of an envelope (key order independent). */
  digest(envelope: AdminActionEnvelope): string {
    return canonicalDigest({
      domain: envelope.domain,
      actor: normaliseAddress(envelope.actor),
      action: envelope.action,
      target: envelope.target,
      params: envelope.params ?? {},
      nonce: envelope.nonce,
      expiresAt: envelope.expiresAt,
    });
  }

  nextNonce(actor: string): number {
    return this.nextNonces.get(normaliseAddress(actor)) ?? 0;
  }

  hasExecuted(digest: string): boolean {
    return this.executed.has(digest);
  }

  execute<T>(
    envelope: AdminActionEnvelope,
    handler: () => T,
  ): AdminActionExecution<T> {
    const digest = this.digest(envelope);
    const actor = normaliseAddress(envelope.actor ?? '');

    // Idempotent retry / replay of an already executed action.
    const prior = this.executed.get(digest);
    if (prior) {
      if (
        envelope.idempotencyKey &&
        prior.idempotencyKey === envelope.idempotencyKey
      ) {
        this.audit(
          envelope,
          digest,
          'success',
          'idempotent duplicate: returned first result',
        );
        return { status: 'DUPLICATE', digest, result: prior.result as T };
      }
      return this.deny(
        envelope,
        digest,
        'REPLAY',
        'admin action already executed',
      );
    }

    if (envelope.idempotencyKey) {
      const bound = this.byIdempotencyKey.get(envelope.idempotencyKey);
      if (bound && bound !== digest) {
        return this.deny(
          envelope,
          digest,
          'IDEMPOTENCY_CONFLICT',
          'idempotency key already used for a different action',
        );
      }
    }

    if (envelope.domain !== this.domain) {
      return this.deny(
        envelope,
        digest,
        'DOMAIN_MISMATCH',
        `envelope domain ${envelope.domain} != ${this.domain}`,
      );
    }
    if (!actor || !envelope.action || !envelope.target) {
      return this.deny(
        envelope,
        digest,
        'INVALID_INPUT',
        'actor, action and target are required',
      );
    }

    const now = this.now();
    if (!Number.isFinite(envelope.expiresAt) || envelope.expiresAt <= now) {
      return this.deny(
        envelope,
        digest,
        'EXPIRED',
        'admin action envelope expired',
      );
    }
    if (envelope.expiresAt - now > this.maxTtlMs) {
      return this.deny(
        envelope,
        digest,
        'TTL_TOO_LONG',
        'admin action envelope lifetime too long',
      );
    }

    if (this.inFlight.has(digest)) {
      return this.deny(
        envelope,
        digest,
        'IN_PROGRESS',
        'admin action is already executing',
      );
    }

    const expected = this.nextNonce(actor);
    if (!Number.isInteger(envelope.nonce) || envelope.nonce !== expected) {
      return this.deny(
        envelope,
        digest,
        'NONCE_MISMATCH',
        `nonce ${envelope.nonce} != expected ${expected}`,
      );
    }

    this.inFlight.add(digest);
    this.audit(envelope, digest, 'attempted');
    try {
      const result = handler();
      // Consume only after success.
      this.executed.set(digest, {
        digest,
        idempotencyKey: envelope.idempotencyKey,
        result,
        executedAt: now,
      });
      if (envelope.idempotencyKey)
        this.byIdempotencyKey.set(envelope.idempotencyKey, digest);
      this.nextNonces.set(actor, expected + 1);
      this.audit(envelope, digest, 'success');
      return { status: 'EXECUTED', digest, result };
    } catch (err) {
      this.audit(envelope, digest, 'failed', (err as Error)?.message);
      throw err;
    } finally {
      this.inFlight.delete(digest);
    }
  }

  private deny(
    envelope: AdminActionEnvelope,
    digest: string,
    code: AdminSecurityError['code'],
    message: string,
  ): never {
    this.audit(envelope, digest, 'denied', `${code}: ${message}`);
    throw new AdminSecurityError(code, message);
  }

  private audit(
    envelope: AdminActionEnvelope,
    digest: string,
    outcome: 'attempted' | 'success' | 'denied' | 'failed',
    reason?: string,
  ): void {
    this.deps.audit?.record({
      actor: envelope.actor || 'unknown',
      action: `admin.${envelope.action || 'unknown'}`,
      category: 'governance',
      target: envelope.target,
      outcome,
      reason,
      correlationId: digest,
      params: {
        domain: envelope.domain,
        nonce: envelope.nonce,
        params: envelope.params,
      },
    });
  }
}
