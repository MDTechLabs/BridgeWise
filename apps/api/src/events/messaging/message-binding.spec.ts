import { assertBoundTo, MessageBinding, MessageBindingError, NonceTracker, nonceDomain } from './message-binding';

const route: MessageBinding = { sourceChain: 'stellar', destinationChain: 'ethereum', bridgeInstance: 'bridge-1' };

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as MessageBindingError).code;
  }
  return undefined;
};

describe('assertBoundTo', () => {
  it('accepts a message for the expected route', () => {
    expect(() => assertBoundTo({ ...route }, route)).not.toThrow();
  });

  it('rejects each mismatched field with its own code', () => {
    expect(codeOf(() => assertBoundTo({ ...route, sourceChain: 'solana' }, route))).toBe('WRONG_SOURCE_CHAIN');
    expect(codeOf(() => assertBoundTo({ ...route, destinationChain: 'polygon' }, route))).toBe('WRONG_DESTINATION_CHAIN');
    expect(codeOf(() => assertBoundTo({ ...route, bridgeInstance: 'bridge-2' }, route))).toBe('WRONG_BRIDGE_INSTANCE');
  });

  it('rejects empty fields', () => {
    expect(codeOf(() => assertBoundTo({ ...route, bridgeInstance: ' ' }, route))).toBe('INVALID_BINDING');
  });
});

describe('NonceTracker', () => {
  it('accepts nonces in order and refuses a replay', () => {
    const t = new NonceTracker();
    t.consume(route, 0);
    t.consume(route, 1);
    expect(codeOf(() => t.consume(route, 1))).toBe('INVALID_BINDING');
  });

  it('keeps a separate sequence per route', () => {
    const t = new NonceTracker();
    const other = { ...route, destinationChain: 'polygon' };
    t.consume(route, 0);
    expect(() => t.consume(other, 0)).not.toThrow();
    expect(nonceDomain(route)).not.toBe(nonceDomain(other));
  });

  it('rejects invalid nonces', () => {
    const t = new NonceTracker();
    for (const bad of [-1, 1.5, Number.NaN]) expect(codeOf(() => t.consume(route, bad))).toBe('INVALID_BINDING');
  });
});
