import { BadRequestException } from '@nestjs/common';
import { TransferStateMachineService } from './transfer-state-machine.service';

describe('TransferStateMachineService.complete (#1596)', () => {
  let service: TransferStateMachineService;

  const confirmed = (id: string) => {
    service.create(id);
    for (const s of ['locked', 'validated', 'submitted', 'confirmed'] as const) service.transition(id, s);
  };

  beforeEach(() => {
    service = new TransferStateMachineService();
  });

  it('completes a confirmed transfer', () => {
    confirmed('t1');
    expect(service.complete('t1').current).toBe('completed');
  });

  it('treats a duplicate relayer submission as a no-op', () => {
    confirmed('t2');
    service.complete('t2');
    const again = service.complete('t2');

    expect(again.current).toBe('completed');
    expect(again.history.filter((h) => h.to === 'completed')).toHaveLength(1);
  });

  it('still rejects completing a transfer that has not been confirmed', () => {
    service.create('t3');
    service.transition('t3', 'locked');
    expect(() => service.complete('t3')).toThrow(BadRequestException);
  });

  it('still rejects completing a refunded transfer', () => {
    service.create('t4');
    service.transition('t4', 'locked');
    service.transition('t4', 'refunded');
    expect(() => service.complete('t4')).toThrow(BadRequestException);
    expect(service.get('t4').current).toBe('refunded');
  });

  it('reports an unknown transfer', () => {
    expect(() => service.complete('missing')).toThrow(/No state machine/);
  });
});
