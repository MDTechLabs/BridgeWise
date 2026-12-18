/**
 * Explicit transfer state transition validation (#1594).
 *
 * Makes the transfer lifecycle rules explicit: which transitions exist, which
 * actors may trigger them, which evidence must exist before a transition is
 * accepted, and which states are terminal. Repeated delivery of the current
 * state is treated as an idempotent no-op.
 */
import { TransferState } from './types';

export type TransferActor = 'user' | 'relayer' | 'operator' | 'system';

export interface TransferTransitionRule {
  from: TransferState;
  to: TransferState;
  actors: TransferActor[];
  requiredEvidence?: string[];
}

export interface TransferTransitionRequest {
  current: TransferState;
  next: TransferState;
  actor: TransferActor;
  evidence?: Record<string, boolean>;
}

export type TransferTransitionRejectionCode =
  | 'INVALID_TRANSITION'
  | 'TERMINAL_STATE'
  | 'UNAUTHORIZED_ACTOR'
  | 'MISSING_EVIDENCE';

export interface TransferTransitionValidation {
  allowed: boolean;
  idempotent: boolean;
  code?: TransferTransitionRejectionCode;
  reason?: string;
}

export class TransferTransitionValidationError extends Error {
  constructor(
    public readonly code: TransferTransitionRejectionCode,
    message: string,
  ) {
    super(message);
    this.name = 'TransferTransitionValidationError';
  }
}

export const TERMINAL_TRANSFER_STATES: readonly TransferState[] = ['COMPLETED', 'REFUNDED'];

const ALL: TransferActor[] = ['user', 'relayer', 'operator', 'system'];

/**
 * Authoritative transition table. `requiredEvidence` keys must be `true` in
 * the request evidence map for the transition to be accepted.
 */
export const TRANSFER_TRANSITION_RULES: readonly TransferTransitionRule[] = [
  { from: 'CREATED', to: 'VALIDATING', actors: ALL },
  { from: 'CREATED', to: 'FAILED', actors: ALL },
  { from: 'VALIDATING', to: 'ROUTE_SELECTED', actors: ['relayer', 'system'], requiredEvidence: ['routeValidated'] },
  { from: 'VALIDATING', to: 'FAILED', actors: ['relayer', 'operator', 'system'] },
  { from: 'ROUTE_SELECTED', to: 'BRIDGE_LOCKING', actors: ['relayer', 'system'] },
  { from: 'ROUTE_SELECTED', to: 'FAILED', actors: ['relayer', 'operator', 'system'] },
  { from: 'BRIDGE_LOCKING', to: 'BRIDGE_LOCKED', actors: ['relayer', 'system'], requiredEvidence: ['sourceLockConfirmed'] },
  { from: 'BRIDGE_LOCKING', to: 'FAILED', actors: ['relayer', 'operator', 'system'] },
  { from: 'BRIDGE_LOCKING', to: 'RECOVERING', actors: ['operator', 'system'] },
  { from: 'BRIDGE_LOCKED', to: 'EXECUTING', actors: ['relayer', 'system'] },
  { from: 'BRIDGE_LOCKED', to: 'FAILED', actors: ['relayer', 'operator', 'system'] },
  { from: 'BRIDGE_LOCKED', to: 'RECOVERING', actors: ['operator', 'system'] },
  { from: 'EXECUTING', to: 'COMPLETED', actors: ['relayer', 'system'], requiredEvidence: ['destinationFinalized'] },
  { from: 'EXECUTING', to: 'FAILED', actors: ['relayer', 'operator', 'system'] },
  { from: 'EXECUTING', to: 'RECOVERING', actors: ['operator', 'system'] },
  { from: 'FAILED', to: 'RECOVERING', actors: ['operator', 'system'] },
  { from: 'FAILED', to: 'REFUNDED', actors: ['operator', 'system'], requiredEvidence: ['refundSubmitted'] },
  { from: 'RECOVERING', to: 'BRIDGE_LOCKING', actors: ['operator', 'system'] },
  { from: 'RECOVERING', to: 'ROUTE_SELECTED', actors: ['operator', 'system'] },
  { from: 'RECOVERING', to: 'EXECUTING', actors: ['operator', 'system'] },
  { from: 'RECOVERING', to: 'FAILED', actors: ['operator', 'system'] },
  { from: 'RECOVERING', to: 'REFUNDED', actors: ['operator', 'system'], requiredEvidence: ['refundSubmitted'] },
];

export function findTransferTransitionRule(
  from: TransferState,
  to: TransferState,
): TransferTransitionRule | undefined {
  return TRANSFER_TRANSITION_RULES.find((rule) => rule.from === from && rule.to === to);
}

export function validateTransferTransition(
  request: TransferTransitionRequest,
): TransferTransitionValidation {
  const { current, next, actor, evidence } = request;

  // Duplicate delivery of the current state is accepted as a no-op.
  if (current === next) {
    return { allowed: true, idempotent: true };
  }

  if (TERMINAL_TRANSFER_STATES.includes(current)) {
    return {
      allowed: false,
      idempotent: false,
      code: 'TERMINAL_STATE',
      reason: `Transfer is already in terminal state ${current}`,
    };
  }

  const rule = findTransferTransitionRule(current, next);
  if (!rule) {
    return {
      allowed: false,
      idempotent: false,
      code: 'INVALID_TRANSITION',
      reason: `Invalid transfer transition: ${current} -> ${next}`,
    };
  }

  if (!rule.actors.includes(actor)) {
    return {
      allowed: false,
      idempotent: false,
      code: 'UNAUTHORIZED_ACTOR',
      reason: `Actor ${actor} cannot perform transition ${current} -> ${next}`,
    };
  }

  const missing = (rule.requiredEvidence ?? []).filter((key) => evidence?.[key] !== true);
  if (missing.length > 0) {
    return {
      allowed: false,
      idempotent: false,
      code: 'MISSING_EVIDENCE',
      reason: `Missing required evidence for ${current} -> ${next}: ${missing.join(', ')}`,
    };
  }

  return { allowed: true, idempotent: false };
}

export function assertValidTransferTransition(
  request: TransferTransitionRequest,
): TransferTransitionValidation {
  const result = validateTransferTransition(request);
  if (!result.allowed) {
    throw new TransferTransitionValidationError(
      result.code ?? 'INVALID_TRANSITION',
      result.reason ?? 'Invalid transfer transition',
    );
  }
  return result;
}
