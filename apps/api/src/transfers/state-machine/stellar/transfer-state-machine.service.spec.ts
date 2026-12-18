import { BadRequestException } from '@nestjs/common';
import { TransferStateMachineService } from './transfer-state-machine.service';
import { TransferState } from './transfer-state-machine.types';

describe('TransferStateMachineService', () => {
  let service: TransferStateMachineService;

  const walk = (id: string, path: TransferState[]) => {
    service.create(id);
    for (const s of path) service.transition(id, s);
  };

  beforeEach(() => {
    service = new TransferStateMachineService();
  });

  describe('refunded is terminal (#1595)', () => {
    it.each<TransferState>(['completed', 'confirmed', 'submitted', 'failed', 'pending', 'refunded'])(
      'rejects refunded -> %s and leaves the transfer refunded',
      (next) => {
        walk('t1', ['locked', 'refunded']);
        expect(() => service.transition('t1', next)).toThrow(BadRequestException);

        const state = service.get('t1');
        expect(state.current).toBe('refunded');
        expect(state.isTerminal).toBe(true);
        expect(state.history.map((h) => h.to)).toEqual(['locked', 'refunded']);
      },
    );

    it('rejects completing a transfer that was refunded after failing', () => {
      walk('t2', ['failed', 'refunded']);
      expect(() => service.transition('t2', 'completed')).toThrow(/refunded -> completed/);
    });
  });

  it('allows the normal path to completed, which is also terminal', () => {
    walk('t3', ['locked', 'validated', 'submitted', 'confirmed', 'completed']);
    expect(service.get('t3').isTerminal).toBe(true);
    expect(() => service.transition('t3', 'refunded')).toThrow(BadRequestException);
  });

  it('recover moves only failed transfers to refunded', () => {
    walk('t4', ['failed']);
    expect(service.recover('t4').current).toBe('refunded');
    expect(() => service.recover('t4')).toThrow(BadRequestException);
  });
});
