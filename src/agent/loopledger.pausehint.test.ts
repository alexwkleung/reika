import { afterEach, describe, expect, it } from 'vitest';
import { buildAgentLoopLedger, buildWithdrawalDirective } from './loopledger.js';

const saved = process.env.REIKA_EDIT_POSITION;
afterEach(() => {
  if (saved === undefined) delete process.env.REIKA_EDIT_POSITION;
  else process.env.REIKA_EDIT_POSITION = saved;
});

const agentTools = new Set(['read', 'grep', 'edit', 'write', 'bash']);
const HINT = /insert_after\), or replace start_line\.\.end_line using the N:hash/;

// #1132: the pause is where a model must edit without the bytes old_string needs.
describe('pause names the positional edit', () => {
  it('in the ledger and the refusal when the flag is on', () => {
    process.env.REIKA_EDIT_POSITION = '1';
    expect(buildAgentLoopLedger([], true, agentTools)).toMatch(HINT);
    expect(buildWithdrawalDirective(agentTools)).toMatch(HINT);
    expect(buildWithdrawalDirective(agentTools)).toMatch(
      /writes nothing and the reply says what to fix, so make the edit directly/,
    );
  });

  it('nowhere with the flag off, and not where edit is not offered', () => {
    delete process.env.REIKA_EDIT_POSITION;
    expect(buildAgentLoopLedger([], true, agentTools)).not.toMatch(HINT);
    expect(buildWithdrawalDirective(agentTools)).not.toMatch(HINT);
    process.env.REIKA_EDIT_POSITION = '1';
    expect(buildWithdrawalDirective(new Set(['read', 'bash']))).not.toMatch(HINT);
  });

  it('leaves the unpaused ledger alone', () => {
    process.env.REIKA_EDIT_POSITION = '1';
    expect(buildAgentLoopLedger([], false, agentTools)).not.toMatch(HINT);
  });
});
