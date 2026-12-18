import { FinalityPolicy } from './finality-thresholds';
import { ChainObservation, DestinationRef, PendingTransfer, reconcileAll, reconcileTransfer } from './reorg-reconciler';

// ethereum needs 64 confirmations: a transaction in block 100 is final at head 163
const policy = new FinalityPolicy();
const destination: DestinationRef = { chain: 'ethereum', txHash: '0xtx', blockNumber: 100, blockHash: '0xaaa' };
const transfer: PendingTransfer = { id: 'transfer-1', destination };
const seen = (headBlock: number, inclusion: ChainObservation['inclusion']): ChainObservation => ({ headBlock, inclusion });

describe('reorg reconciliation (#1609)', () => {
  it('keeps waiting while the transaction is included but not final', () => {
    const d = reconcileTransfer(transfer, seen(150, { blockNumber: 100, blockHash: '0xaaa' }), policy);
    expect(d.action).toBe('keep_waiting');
    expect(d.evidence.moved).toBe(false);
  });

  it('confirms once the included transaction is final', () => {
    const d = reconcileTransfer(transfer, seen(163, { blockNumber: 100, blockHash: '0xaaa' }), policy);
    expect(d).toMatchObject({ transferId: 'transfer-1', action: 'mark_confirmed', reason: 'final' });
  });

  it('counts finality from the new block when a reorg re-included the transaction', () => {
    const moved = { blockNumber: 120, blockHash: '0xbbb' };
    // deep enough counted from block 100, but not from block 120
    const early = reconcileTransfer(transfer, seen(170, moved), policy);
    expect(early.action).toBe('keep_waiting');
    expect(early.evidence.moved).toBe(true);
    const done = reconcileTransfer(transfer, seen(183, moved), policy);
    expect(done.action).toBe('mark_confirmed');
    expect(done.evidence).toMatchObject({ moved: true, recordedBlockHash: '0xaaa', inclusion: moved });
  });

  it('does not resubmit while a dropped transaction could still be re-included', () => {
    const d = reconcileTransfer(transfer, seen(130, null), policy);
    expect(d.action).toBe('keep_waiting');
    expect(d.reason).toContain('reorg window');
  });

  it('resubmits only after the reorg window has passed with the transaction still absent', () => {
    expect(reconcileTransfer(transfer, seen(162, null), policy).action).toBe('keep_waiting');
    const d = reconcileTransfer(transfer, seen(163, null), policy);
    expect(d.action).toBe('resubmit');
    expect(d.evidence).toMatchObject({ txHash: '0xtx', headBlock: 163, inclusion: null });
  });

  it('gives the same decision for the same observation, so reruns are safe', () => {
    const obs = seen(200, null);
    expect(reconcileTransfer(transfer, obs, policy)).toEqual(reconcileTransfer(transfer, obs, policy));
  });

  it('reconciles a batch and never acts on a failed or unconfigured observation', async () => {
    const other: PendingTransfer = { id: 'transfer-2', destination: { ...destination, txHash: '0xother' } };
    const unknown: PendingTransfer = { id: 'transfer-3', destination: { ...destination, chain: 'solana' } };
    const flaky: PendingTransfer = { id: 'transfer-4', destination: { ...destination, txHash: '0xflaky' } };
    const decisions = await reconcileAll(
      [transfer, other, unknown, flaky],
      async (d) => {
        if (d.txHash === '0xflaky') throw new Error('rpc timeout');
        return d.txHash === '0xother' ? seen(500, null) : seen(500, { blockNumber: 100, blockHash: '0xaaa' });
      },
      policy,
    );
    expect(decisions.map((d) => [d.transferId, d.action])).toEqual([
      ['transfer-1', 'mark_confirmed'],
      ['transfer-2', 'resubmit'],
      ['transfer-3', 'keep_waiting'],
      ['transfer-4', 'keep_waiting'],
    ]);
    expect(decisions[2].reason).toContain('no finality rule configured');
    expect(decisions[3].reason).toBe('observation failed: rpc timeout');
  });
});
