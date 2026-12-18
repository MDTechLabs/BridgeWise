import { Injectable } from '@nestjs/common';

export interface VerifierSet {
  /** Strictly increasing; each rotation moves to `epoch + 1`. */
  epoch: number;
  /** Distinct signer ids (addresses or public keys). */
  signers: string[];
  /** Signatures needed from distinct members of this set. */
  threshold: number;
}

export type VerifierSetErrorCode =
  | 'INVALID_SET'
  | 'BAD_EPOCH'
  | 'NO_OVERLAP'
  | 'FUTURE_EPOCH'
  | 'STALE_EPOCH'
  | 'DUPLICATE_SIGNER'
  | 'THRESHOLD_NOT_MET';

export class VerifierSetError extends Error {
  constructor(readonly code: VerifierSetErrorCode, message: string) {
    super(`${code}: ${message}`);
  }
}

/**
 * #1616 #1617: signatures are only valid for the verifier-set epoch they name.
 * On rotation the previous epoch stays valid for `overlapMs`, so messages
 * signed just before the rotation are not stranded; after that only the
 * current epoch counts. Signer ids are expected to be already authenticated
 * (recovered from a verified signature) before they reach this class.
 */
@Injectable()
export class VerifierSetRegistry {
  private current: VerifierSet;
  private previous?: { set: VerifierSet; validUntil: number };

  constructor(initial: VerifierSet) {
    VerifierSetRegistry.assertWellFormed(initial);
    this.current = this.copy(initial);
  }

  get currentEpoch(): number {
    return this.current.epoch;
  }

  /** Rotates to `next`. The old set keeps verifying until `now + overlapMs`. */
  rotate(next: VerifierSet, overlapMs: number, now = Date.now()): void {
    VerifierSetRegistry.assertWellFormed(next);
    if (!Number.isFinite(overlapMs) || overlapMs < 0) {
      throw new VerifierSetError('INVALID_SET', 'overlapMs must be a non-negative number');
    }
    if (next.epoch !== this.current.epoch + 1) {
      throw new VerifierSetError('BAD_EPOCH', `expected epoch ${this.current.epoch + 1}, got ${next.epoch}`);
    }
    // Continuity: enough of the old set must carry over to vouch for the new one.
    const retained = next.signers.filter((s) => this.current.signers.includes(s)).length;
    if (retained < Math.min(this.current.threshold, next.threshold)) {
      throw new VerifierSetError('NO_OVERLAP', `only ${retained} signers carry over from epoch ${this.current.epoch}`);
    }
    this.previous = { set: this.current, validUntil: now + overlapMs };
    this.current = this.copy(next);
  }

  /** Throws unless `signers` meet the threshold of the set for `epoch`. */
  assertSignatures(epoch: number, signers: string[], now = Date.now()): void {
    const set = this.setFor(epoch, now);
    const distinct = new Set(signers);
    if (distinct.size !== signers.length) {
      throw new VerifierSetError('DUPLICATE_SIGNER', 'the same signer appears more than once');
    }
    const valid = signers.filter((s) => set.signers.includes(s)).length;
    if (valid < set.threshold) {
      throw new VerifierSetError('THRESHOLD_NOT_MET', `${valid}/${set.threshold} valid signers for epoch ${epoch}`);
    }
  }

  private setFor(epoch: number, now: number): VerifierSet {
    if (epoch === this.current.epoch) return this.current;
    if (epoch > this.current.epoch) {
      throw new VerifierSetError('FUTURE_EPOCH', `epoch ${epoch} is not active yet`);
    }
    if (this.previous && epoch === this.previous.set.epoch && now < this.previous.validUntil) {
      return this.previous.set;
    }
    throw new VerifierSetError('STALE_EPOCH', `epoch ${epoch} is no longer accepted`);
  }

  private copy(set: VerifierSet): VerifierSet {
    return { ...set, signers: [...set.signers] };
  }

  private static assertWellFormed(set: VerifierSet): void {
    const distinct = new Set(set.signers);
    if (
      !Number.isInteger(set.epoch) ||
      set.epoch < 0 ||
      distinct.size !== set.signers.length ||
      !Number.isInteger(set.threshold) ||
      set.threshold < 1 ||
      set.threshold > set.signers.length
    ) {
      throw new VerifierSetError('INVALID_SET', 'epoch, distinct signers and 1 <= threshold <= signers are required');
    }
  }
}
