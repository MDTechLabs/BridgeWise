import {
  buildCanonicalTransferIdentity,
  deriveCanonicalTransferId,
  InvalidTransferIdentityError,
  isSameCanonicalTransfer,
  linkDestinationTransfer,
} from './canonical-transfer-identity';

describe('canonical transfer identity', () => {
  it('derives a deterministic id from the source-chain origin', () => {
    const id = deriveCanonicalTransferId({
      sourceChainId: 'Stellar',
      sourceTxHash: '0xABCDEF',
      sourceEventIndex: 2,
    });
    expect(id).toBe('stellar:abcdef:2');
  });

  it('normalizes equivalent source references to the same identity', () => {
    const a = buildCanonicalTransferIdentity({
      sourceChainId: 1,
      sourceTxHash: 'ABCD',
      sourceEventIndex: 0,
    });
    const b = buildCanonicalTransferIdentity({
      sourceChainId: ' 1 ',
      sourceTxHash: '0xabcd',
      sourceEventIndex: 0,
    });
    expect(a.canonicalTransferId).toBe(b.canonicalTransferId);
    expect(
      isSameCanonicalTransfer(
        { sourceChainId: 1, sourceTxHash: 'ABCD', sourceEventIndex: 0 },
        { sourceChainId: '1', sourceTxHash: '0xabcd', sourceEventIndex: 0 },
      ),
    ).toBe(true);
  });

  it('links a destination observation to the same canonical id', () => {
    const canonical = buildCanonicalTransferIdentity({
      sourceChainId: 'stellar',
      sourceTxHash: 'aa11',
      sourceEventIndex: 1,
    });
    const destination = linkDestinationTransfer(canonical.canonicalTransferId, {
      destinationChainId: 'ethereum',
      destinationTxHash: '0xBB22',
      destinationEventIndex: 0,
    });
    expect(destination.canonicalTransferId).toBe(canonical.canonicalTransferId);
    expect(destination.destinationTxHash).toBe('bb22');
  });

  it('rejects empty or malformed references', () => {
    expect(() =>
      deriveCanonicalTransferId({
        sourceChainId: '',
        sourceTxHash: 'abcd',
        sourceEventIndex: 0,
      }),
    ).toThrow(InvalidTransferIdentityError);

    expect(() =>
      deriveCanonicalTransferId({
        sourceChainId: 1,
        sourceTxHash: 'not-hex',
        sourceEventIndex: 0,
      }),
    ).toThrow(InvalidTransferIdentityError);

    expect(() =>
      deriveCanonicalTransferId({
        sourceChainId: 1,
        sourceTxHash: 'abcd',
        sourceEventIndex: -1,
      }),
    ).toThrow(InvalidTransferIdentityError);
  });
});
