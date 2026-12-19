/**
 * Per-source-chain relayer submission rate limiter.
 *
 * Enforces deterministic fixed-window submission count, optional per-window
 * volume caps, and optional per-relayer cooldowns per source chain before
 * dispatching transactions on-chain.
 *
 * Non-mutation guarantee: rejected checks never record a submission or mutate
 * accounting counters.
 */

export interface SourceChainRateLimitRule {
  /** Source chain identifier (e.g. "ethereum", "1", "stellar"). */
  sourceChainId: string;
  /** Whether submissions from this source chain are enabled. */
  enabled: boolean;
  /** Window duration in milliseconds (must be >= 1000). */
  windowMs: number;
  /** Maximum total submissions allowed per window for this source chain. */
  maxSubmissionsPerWindow: number;
  /** Optional minimum interval between consecutive submissions (ms). */
  minIntervalMs?: number;
  /** Optional maximum aggregate volume allowed per window (in base units). */
  maxVolumePerWindow?: bigint;
}

export type RateLimitRejectionCode =
  | 'CHAIN_NOT_CONFIGURED'
  | 'CHAIN_DISABLED'
  | 'SUBMISSION_LIMIT_EXCEEDED'
  | 'VOLUME_LIMIT_EXCEEDED'
  | 'COOLDOWN_ACTIVE'
  | 'INVALID_AMOUNT';

export interface RateLimitCheckResult {
  allowed: boolean;
  sourceChainId: string;
  windowId: number;
  currentCount: number;
  maxSubmissionsPerWindow: number;
  remainingSubmissions: number;
  retryAfterMs: number;
  rejectionCode?: RateLimitRejectionCode;
  diagnostic?: string;
}

export interface SourceChainRateLimitSnapshot {
  sourceChainId: string;
  enabled: boolean;
  windowId: number;
  submissionCount: number;
  maxSubmissionsPerWindow: number;
  remainingSubmissions: number;
  volumeUsed: bigint;
  maxVolumePerWindow?: bigint;
  lastSubmissionAtMs: number | null;
}

interface ChainWindowState {
  windowId: number;
  submissionCount: number;
  volumeUsed: bigint;
  lastSubmissionAtMs: number | null;
}

export class SourceChainRateLimiter {
  private readonly rules = new Map<string, SourceChainRateLimitRule>();
  private readonly states = new Map<string, ChainWindowState>();
  private readonly now: () => number;

  constructor(
    initialRules: SourceChainRateLimitRule[] = [],
    clock: () => number = () => Date.now(),
  ) {
    this.now = clock;
    for (const rule of initialRules) {
      this.setRule(rule);
    }
  }

  private normalizeChainId(sourceChainId: string): string {
    return sourceChainId.trim().toLowerCase();
  }

  setRule(rule: SourceChainRateLimitRule): void {
    const key = this.normalizeChainId(rule.sourceChainId);
    if (!key) {
      throw new Error('sourceChainId must be a non-empty string');
    }
    if (!Number.isFinite(rule.windowMs) || rule.windowMs < 1_000) {
      throw new Error('windowMs must be >= 1000');
    }
    if (
      !Number.isInteger(rule.maxSubmissionsPerWindow) ||
      rule.maxSubmissionsPerWindow < 1
    ) {
      throw new Error('maxSubmissionsPerWindow must be a positive integer');
    }
    if (
      rule.minIntervalMs !== undefined &&
      (!Number.isFinite(rule.minIntervalMs) ||
        rule.minIntervalMs < 0 ||
        rule.minIntervalMs > rule.windowMs)
    ) {
      throw new Error('minIntervalMs must be between 0 and windowMs');
    }
    if (
      rule.maxVolumePerWindow !== undefined &&
      rule.maxVolumePerWindow < 0n
    ) {
      throw new Error('maxVolumePerWindow must be non-negative');
    }

    this.rules.set(key, {
      ...rule,
      sourceChainId: key,
    });
  }

  getRule(sourceChainId: string): SourceChainRateLimitRule | undefined {
    return this.rules.get(this.normalizeChainId(sourceChainId));
  }

  /**
   * Read-only evaluation of whether a submission is allowed right now.
   * Never mutates internal state.
   */
  check(
    sourceChainId: string,
    amount: bigint = 0n,
    timestampMs: number = this.now(),
  ): RateLimitCheckResult {
    const key = this.normalizeChainId(sourceChainId);
    const rule = this.rules.get(key);
    if (!rule) {
      return {
        allowed: false,
        sourceChainId: key,
        windowId: 0,
        currentCount: 0,
        maxSubmissionsPerWindow: 0,
        remainingSubmissions: 0,
        retryAfterMs: 0,
        rejectionCode: 'CHAIN_NOT_CONFIGURED',
        diagnostic: `Source chain "${key}" has no configured submission rate limit policy`,
      };
    }

    if (!rule.enabled) {
      return {
        allowed: false,
        sourceChainId: key,
        windowId: Math.floor(timestampMs / rule.windowMs),
        currentCount: 0,
        maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
        remainingSubmissions: 0,
        retryAfterMs: 0,
        rejectionCode: 'CHAIN_DISABLED',
        diagnostic: `Source chain "${key}" submissions are disabled`,
      };
    }

    if (amount < 0n) {
      return {
        allowed: false,
        sourceChainId: key,
        windowId: Math.floor(timestampMs / rule.windowMs),
        currentCount: 0,
        maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
        remainingSubmissions: 0,
        retryAfterMs: 0,
        rejectionCode: 'INVALID_AMOUNT',
        diagnostic: 'Submission amount must be non-negative',
      };
    }

    const windowId = Math.floor(timestampMs / rule.windowMs);
    const windowEndMs = (windowId + 1) * rule.windowMs;
    const state = this.states.get(key);
    const currentCount =
      state && state.windowId === windowId ? state.submissionCount : 0;
    const currentVolume =
      state && state.windowId === windowId ? state.volumeUsed : 0n;

    if (currentCount >= rule.maxSubmissionsPerWindow) {
      return {
        allowed: false,
        sourceChainId: key,
        windowId,
        currentCount,
        maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
        remainingSubmissions: 0,
        retryAfterMs: Math.max(0, windowEndMs - timestampMs),
        rejectionCode: 'SUBMISSION_LIMIT_EXCEEDED',
        diagnostic: `Source chain "${key}" reached ${currentCount}/${rule.maxSubmissionsPerWindow} submissions in window ${windowId}`,
      };
    }

    if (
      rule.maxVolumePerWindow !== undefined &&
      rule.maxVolumePerWindow > 0n &&
      currentVolume + amount > rule.maxVolumePerWindow
    ) {
      return {
        allowed: false,
        sourceChainId: key,
        windowId,
        currentCount,
        maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
        remainingSubmissions: rule.maxSubmissionsPerWindow - currentCount,
        retryAfterMs: Math.max(0, windowEndMs - timestampMs),
        rejectionCode: 'VOLUME_LIMIT_EXCEEDED',
        diagnostic: `Source chain "${key}" volume cap exceeded for window ${windowId}`,
      };
    }

    if (
      rule.minIntervalMs !== undefined &&
      rule.minIntervalMs > 0 &&
      state?.lastSubmissionAtMs !== null &&
      state?.lastSubmissionAtMs !== undefined
    ) {
      const nextAllowedMs = state.lastSubmissionAtMs + rule.minIntervalMs;
      if (timestampMs < nextAllowedMs) {
        return {
          allowed: false,
          sourceChainId: key,
          windowId,
          currentCount,
          maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
          remainingSubmissions: rule.maxSubmissionsPerWindow - currentCount,
          retryAfterMs: nextAllowedMs - timestampMs,
          rejectionCode: 'COOLDOWN_ACTIVE',
          diagnostic: `Source chain "${key}" cooldown active for ${nextAllowedMs - timestampMs}ms`,
        };
      }
    }

    return {
      allowed: true,
      sourceChainId: key,
      windowId,
      currentCount,
      maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
      remainingSubmissions: rule.maxSubmissionsPerWindow - currentCount,
      retryAfterMs: 0,
    };
  }

  /**
   * Atomically checks and consumes one submission slot for `sourceChainId`.
   * If rejected, internal counters are NOT mutated.
   */
  tryConsume(
    sourceChainId: string,
    amount: bigint = 0n,
    timestampMs: number = this.now(),
  ): RateLimitCheckResult {
    const result = this.check(sourceChainId, amount, timestampMs);
    if (!result.allowed) {
      return result;
    }

    const key = result.sourceChainId;
    const prev = this.states.get(key);
    if (!prev || prev.windowId !== result.windowId) {
      this.states.set(key, {
        windowId: result.windowId,
        submissionCount: 1,
        volumeUsed: amount,
        lastSubmissionAtMs: timestampMs,
      });
    } else {
      prev.submissionCount += 1;
      prev.volumeUsed += amount;
      prev.lastSubmissionAtMs = timestampMs;
    }

    const updated = this.states.get(key)!;
    return {
      ...result,
      currentCount: updated.submissionCount,
      remainingSubmissions:
        result.maxSubmissionsPerWindow - updated.submissionCount,
    };
  }

  getSnapshot(
    sourceChainId: string,
    timestampMs: number = this.now(),
  ): SourceChainRateLimitSnapshot | undefined {
    const key = this.normalizeChainId(sourceChainId);
    const rule = this.rules.get(key);
    if (!rule) return undefined;

    const windowId = Math.floor(timestampMs / rule.windowMs);
    const state = this.states.get(key);
    const submissionCount =
      state && state.windowId === windowId ? state.submissionCount : 0;
    const volumeUsed =
      state && state.windowId === windowId ? state.volumeUsed : 0n;

    return {
      sourceChainId: key,
      enabled: rule.enabled,
      windowId,
      submissionCount,
      maxSubmissionsPerWindow: rule.maxSubmissionsPerWindow,
      remainingSubmissions: Math.max(
        0,
        rule.maxSubmissionsPerWindow - submissionCount,
      ),
      volumeUsed,
      maxVolumePerWindow: rule.maxVolumePerWindow,
      lastSubmissionAtMs: state?.lastSubmissionAtMs ?? null,
    };
  }
}
