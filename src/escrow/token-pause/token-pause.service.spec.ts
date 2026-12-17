import {
  TokenPauseController,
  TokenPauseError,
  RefundableTokenEscrow,
  TokenPauseActor,
} from './token-pause.service';

const admin: TokenPauseActor = { id: 'admin-1', role: 'admin' };
const guardian: TokenPauseActor = { id: 'guardian-1', role: 'guardian' };
const operator: TokenPauseActor = { id: 'operator-1', role: 'operator' };
const user: TokenPauseActor = { id: 'user-1', role: 'user' };

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(TokenPauseError);
    expect((error as TokenPauseError).code).toBe(code);
    return;
  }
  throw new Error(`Expected TokenPauseError ${code}`);
}

describe('#1645 token pause behavior preserves refund access', () => {
  let clock: number;
  let controller: TokenPauseController;
  let escrow: RefundableTokenEscrow;

  beforeEach(() => {
    clock = 1_000_000;
    controller = new TokenPauseController({ clock: () => clock });
    escrow = new RefundableTokenEscrow({ controller, clock: () => clock });
    escrow.registerToken('USDC');
    escrow.registerToken('XLM');
    escrow.fund('alice', 'USDC', 10_000n);
    escrow.fund('bob', 'USDC', 10_000n);
    escrow.fund('alice', 'XLM', 10_000n);
  });

  it('blocks new deposits while paused but still refunds existing principal', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 1_000n);
    controller.pauseToken('USDC', ['deposit'], guardian, 'incident-42');

    expectCode(() => escrow.deposit('m-2', 'bob', 'USDC', 500n), 'token-paused');
    expect(escrow.getState('USDC').liabilities).toBe(1_000n);

    // Refund remains available while deposits are paused.
    escrow.refund('m-refund-1', 'alice', 'USDC');
    expect(escrow.getPrincipal('alice', 'USDC')).toBe(0n);
    expect(escrow.getBalance('alice', 'USDC')).toBe(10_000n);
    expect(escrow.getState('USDC').held).toBe(0n);
    expect(escrow.getState('USDC').liabilities).toBe(0n);
  });

  it('blocks releases while paused but keeps refunds live', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 1_000n);
    controller.pauseToken('USDC', ['release'], admin);

    expectCode(() => escrow.release('m-rel-1', 'alice', 'USDC', 400n), 'token-paused');
    expect(escrow.getPrincipal('alice', 'USDC')).toBe(1_000n);

    escrow.refund('m-refund-1', 'alice', 'USDC');
    expect(escrow.getPrincipal('alice', 'USDC')).toBe(0n);
    expect(controller.isPaused('USDC', 'release')).toBe(true);
    expect(controller.isPaused('USDC', 'refund')).toBe(false);
  });

  it('global pause never blocks refunds', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 700n);
    escrow.mint('m-mint', 'bob', 'USDC', 300n);
    controller.pauseAll(['deposit', 'release', 'mint', 'burn'], guardian, 'global halt');

    expect(controller.isPaused('USDC', 'deposit')).toBe(true);
    expect(controller.isPaused('XLM', 'release')).toBe(true);
    expect(controller.isPaused('XLM', 'refund')).toBe(false);

    expectCode(() => escrow.deposit('m-2', 'alice', 'USDC', 100n), 'token-paused');
    expectCode(() => escrow.mint('m-3', 'alice', 'XLM', 100n), 'token-paused');

    escrow.refund('m-refund-a', 'alice', 'USDC');
    escrow.refund('m-refund-b', 'bob', 'USDC');
    expect(escrow.getState('USDC').held).toBe(0n);
    expect(escrow.getState('USDC').liabilities).toBe(0n);
  });

  it('rejects attempts to pause refunds explicitly', () => {
    expectCode(
      () => controller.pauseToken('USDC', ['refund' as never], admin),
      'cannot-pause-refund',
    );
    expectCode(
      () => controller.pauseAll(['refund' as never], guardian),
      'cannot-pause-refund',
    );
    expect(controller.isPaused('USDC', 'refund')).toBe(false);
  });

  it('authorizes only admin and guardian to change pause state', () => {
    expectCode(() => controller.pauseToken('USDC', ['deposit'], operator), 'unauthorized');
    expectCode(() => controller.pauseToken('USDC', ['deposit'], user), 'unauthorized');
    expectCode(() => controller.pauseAll(['release'], operator), 'unauthorized');

    controller.pauseToken('USDC', ['deposit'], admin);
    expectCode(() => controller.resumeToken('USDC', undefined, operator), 'unauthorized');
    expectCode(() => controller.resumeAll(undefined, user), 'unauthorized');
    expect(controller.isPaused('USDC', 'deposit')).toBe(true);
  });

  it('resumes individual scopes without affecting other paused scopes', () => {
    controller.pauseToken('USDC', ['deposit', 'release'], admin);
    controller.resumeToken('USDC', ['deposit'], guardian);

    expect(controller.isPaused('USDC', 'deposit')).toBe(false);
    expect(controller.isPaused('USDC', 'release')).toBe(true);

    escrow.deposit('m-1', 'alice', 'USDC', 250n);
    expectCode(() => escrow.release('m-rel', 'alice', 'USDC', 100n), 'token-paused');

    controller.resumeToken('USDC', undefined, admin);
    escrow.release('m-rel', 'alice', 'USDC', 100n);
    expect(escrow.getPrincipal('alice', 'USDC')).toBe(150n);
  });

  it('resumes global scopes independently', () => {
    controller.pauseAll(['deposit', 'release'], admin);
    controller.resumeAll(['deposit'], guardian);
    expect(controller.isPaused('USDC', 'deposit')).toBe(false);
    expect(controller.isPaused('USDC', 'release')).toBe(true);
    controller.resumeAll(undefined, guardian);
    expect(controller.isPaused('USDC', 'release')).toBe(false);
  });

  it('blocks mint and burn while paused but lets refunds settle', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 1_000n);
    controller.pauseToken('USDC', ['mint', 'burn'], admin);

    expectCode(() => escrow.mint('m-mint', 'bob', 'USDC', 100n), 'token-paused');
    expectCode(() => escrow.burn('m-burn', 'alice', 'USDC', 100n), 'token-paused');

    escrow.refund('m-refund', 'alice', 'USDC');
    expect(escrow.getState('USDC').liabilities).toBe(0n);
  });

  it('does not mutate accounting state when pausing or resuming', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 1_000n, 25n);
    const before = escrow.getState('USDC');
    controller.pauseToken('USDC', ['deposit', 'release'], admin);
    expect(escrow.getState('USDC')).toEqual(before);
    controller.resumeToken('USDC', undefined, admin);
    expect(escrow.getState('USDC')).toEqual(before);
  });

  it('rejects duplicate refund/release message IDs and invalid scopes', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 500n);
    escrow.refund('m-refund', 'alice', 'USDC');
    expectCode(() => escrow.refund('m-refund', 'alice', 'USDC'), 'duplicate-message');
    expectCode(
      () => controller.pauseToken('USDC', ['deposit', 'bogus' as never], admin),
      'invalid-scope',
    );
  });

  it('records pause/resume/refund audit events without secrets', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 500n);
    controller.pauseToken('USDC', ['deposit'], guardian, 'oracle outage');
    escrow.refund('m-refund', 'alice', 'USDC');

    const audit = controller.getAuditLog();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'pause',
      token: 'USDC',
      scopes: ['deposit'],
      actor: 'guardian-1',
      reason: 'oracle outage',
      timestamp: 1_000_000,
    });
    const escrowAudit = escrow.getAuditLog();
    expect(escrowAudit.at(-1)).toMatchObject({
      action: 'refund',
      token: 'USDC',
      account: 'alice',
      amount: 500n,
    });
    expect(JSON.stringify(audit)).not.toMatch(/secret|private.?key|seed|password/i);
  });

  it('keeps solvency through paused deposit -> refund -> unpause -> release sequences', () => {
    escrow.deposit('m-1', 'alice', 'USDC', 1_000n, 50n);
    controller.pauseToken('USDC', ['deposit', 'release'], admin);
    escrow.refund('m-refund-a', 'alice', 'USDC');
    controller.resumeToken('USDC', undefined, admin);
    escrow.deposit('m-2', 'bob', 'USDC', 2_000n);

    const state = escrow.getState('USDC');
    expect(state.held).toBe(2_050n);
    expect(state.liabilities).toBe(2_000n);
    expect(state.fees).toBe(50n);

    escrow.release('m-rel-b', 'bob', 'USDC', 2_000n);
    const finalState = escrow.getState('USDC');
    expect(finalState.held).toBe(50n);
    expect(finalState.liabilities).toBe(0n);
    expect(finalState.fees).toBe(50n);

    escrow.withdrawFees('USDC', 'treasury', 50n);
    expect(escrow.getState('USDC').held).toBe(0n);
  });
});
