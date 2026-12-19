import {
  assertValidTransferTransition,
  TransferTransitionValidationError,
  validateTransferTransition,
} from './transition-validator';

describe('transfer transition validation', () => {
  it('accepts a valid transition with required evidence', () => {
    const result = validateTransferTransition({
      current: 'VALIDATING',
      next: 'ROUTE_SELECTED',
      actor: 'relayer',
      evidence: { routeValidated: true },
    });
    expect(result.allowed).toBe(true);
    expect(result.idempotent).toBe(false);
  });

  it('rejects an invalid transition', () => {
    const result = validateTransferTransition({
      current: 'CREATED',
      next: 'COMPLETED',
      actor: 'user',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('INVALID_TRANSITION');
  });

  it('rejects an unauthorized actor', () => {
    const result = validateTransferTransition({
      current: 'BRIDGE_LOCKED',
      next: 'EXECUTING',
      actor: 'user',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('UNAUTHORIZED_ACTOR');
  });

  it('requires evidence before accepting a transition', () => {
    const result = validateTransferTransition({
      current: 'EXECUTING',
      next: 'COMPLETED',
      actor: 'relayer',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('MISSING_EVIDENCE');
  });

  it('rejects transitions out of terminal states', () => {
    const result = validateTransferTransition({
      current: 'COMPLETED',
      next: 'FAILED',
      actor: 'operator',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('TERMINAL_STATE');
  });

  it('treats repeated delivery of the current state as idempotent', () => {
    const result = validateTransferTransition({
      current: 'BRIDGE_LOCKED',
      next: 'BRIDGE_LOCKED',
      actor: 'relayer',
    });
    expect(result).toEqual({ allowed: true, idempotent: true });
  });

  it('throws a typed error from assertValidTransferTransition', () => {
    expect(() =>
      assertValidTransferTransition({
        current: 'CREATED',
        next: 'COMPLETED',
        actor: 'system',
      }),
    ).toThrow(TransferTransitionValidationError);
  });
});
