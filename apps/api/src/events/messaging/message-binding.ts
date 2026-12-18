export type BindingErrorCode = 'WRONG_SOURCE_CHAIN' | 'WRONG_DESTINATION_CHAIN' | 'WRONG_BRIDGE_INSTANCE' | 'INVALID_BINDING';

export class MessageBindingError extends Error {
  constructor(readonly code: BindingErrorCode, message: string) {
    super(`${code}: ${message}`);
  }
}

/** The routing fields every message commits to before it is signed. */
export interface MessageBinding {
  sourceChain: string;
  destinationChain: string;
  /** Identifies one deployed bridge (contract address or deployment id). */
  bridgeInstance: string;
}

/**
 * #1613: a message is only executable by the bridge instance, on the
 * destination chain, and from the source chain it was signed for. A message
 * signed for another route or another deployment is rejected, so it cannot be
 * replayed against a different bridge.
 */
export function assertBoundTo(message: MessageBinding, expected: MessageBinding): void {
  for (const [name, value] of Object.entries(message)) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new MessageBindingError('INVALID_BINDING', `${name} must be a non-empty string`);
    }
  }
  if (message.sourceChain !== expected.sourceChain) {
    throw new MessageBindingError('WRONG_SOURCE_CHAIN', `expected ${expected.sourceChain}, got ${message.sourceChain}`);
  }
  if (message.destinationChain !== expected.destinationChain) {
    throw new MessageBindingError(
      'WRONG_DESTINATION_CHAIN',
      `expected ${expected.destinationChain}, got ${message.destinationChain}`
    );
  }
  if (message.bridgeInstance !== expected.bridgeInstance) {
    throw new MessageBindingError(
      'WRONG_BRIDGE_INSTANCE',
      `expected ${expected.bridgeInstance}, got ${message.bridgeInstance}`
    );
  }
}

/** Nonce domain key for one source/destination/bridge route (#1614). */
export function nonceDomain(binding: MessageBinding): string {
  return JSON.stringify([binding.sourceChain, binding.destinationChain, binding.bridgeInstance]);
}

/**
 * #1614 #1615: tracks the next expected nonce per route and refuses a nonce
 * that was already executed on that route, including from another replica
 * that shares this tracker. Nonces on one route do not affect another.
 */
export class NonceTracker {
  private readonly next = new Map<string, number>();

  /** Records `nonce` as executed for the route. Throws if it was used or is out of order. */
  consume(binding: MessageBinding, nonce: number): void {
    if (!Number.isInteger(nonce) || nonce < 0) {
      throw new MessageBindingError('INVALID_BINDING', 'nonce must be a non-negative integer');
    }
    const key = nonceDomain(binding);
    const expected = this.next.get(key) ?? 0;
    if (nonce !== expected) {
      throw new MessageBindingError('INVALID_BINDING', `nonce ${nonce} rejected, expected ${expected}`);
    }
    this.next.set(key, expected + 1);
  }
}
