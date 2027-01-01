// The ledger line of a skipped turn: it names the actual reason, in fixed words only.

import { AGENT_TURN_COPY, type AgentTurnToolCall, JEV_COPY, NO_REPLY_MARK } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { turnSummary, withoutNoReply } from './turn';

const { reasons } = AGENT_TURN_COPY;

const skipped = (
  reason: string | null,
  more: { toolCalls?: AgentTurnToolCall[]; jevMatch?: unknown } = {},
) =>
  turnSummary('Front desk', {
    action: 'skipped',
    contractName: null,
    retrieved: [],
    reason,
    ...more,
  });

const call = (contract: string, more: Partial<AgentTurnToolCall> = {}): AgentTurnToolCall => ({
  contract,
  version: 1,
  callEventId: null,
  kind: 'connector',
  outcome: 'ok',
  ...more,
});

describe('the ledger line of a skipped turn', () => {
  it.each([
    [reasons.deleted, 'agent deleted'],
    [reasons.paused, 'agent paused'],
    [reasons.noReply, 'no reply needed'],
    [reasons.engineOff, 'engine switched off'],
    [reasons.engineNeedsKey, 'engine has no API key'],
  ])('names the reason: %s', (reason, words) => {
    expect(skipped(reason)).toBe(`Front desk skipped a turn: ${words}`);
  });

  it('says no reply was needed when the model wrote the no-reply mark', () => {
    const decision = withoutNoReply({
      retrieved: [],
      piiMasked: 0,
      agentVersion: 1,
      action: 'answered',
      reply: NO_REPLY_MARK,
    });
    expect(decision.action).toBe('skipped');
    expect(skipped(decision.reason ?? null)).toBe('Front desk skipped a turn: no reply needed');
  });

  it.each([null, '', 'Amelia Stone wrote that all is sorted.', reasons.overBudget])(
    'gives no reason, and copies nothing, when the reason is not a known one: %s',
    (reason) => {
      expect(skipped(reason)).toBe('Front desk skipped a turn');
    },
  );

  it.each([
    [JEV_COPY.didNothing(2), { position: 2, otherwise: false }, 'did nothing by rule 2'],
    [
      JEV_COPY.didNothing(null),
      { position: null, otherwise: true },
      'did nothing by its otherwise rule',
    ],
    [JEV_COPY.noRuleMatched, { position: null, otherwise: false }, 'matched no rule'],
    [JEV_COPY.replyRenderedEmpty, { position: 1, otherwise: false }, 'did nothing by rule 1'],
  ])('names the rule of a decision agent: %s', (reason, rule, words) => {
    const jevMatch = { ruleId: null, name: null, action: null, warnings: [], ...rule };
    expect(skipped(reason, { jevMatch })).toBe(`Front desk ${words}`);
    // A match that cannot be read back leaves the reason out.
    expect(skipped(reason, { jevMatch: { broken: true } })).toBe('Front desk skipped a turn');
  });

  it('names the tools an earlier attempt called before the turn was skipped (ADR 0008)', () => {
    const toolCalls = [
      call('stays.availability.check'),
      call('stays.booking.create', { outcome: 'unknown', code: 'result_unknown' }),
    ];
    expect(skipped(reasons.paused, { toolCalls })).toBe(
      'Front desk stopped a turn after calling stays.availability.check, then stays.booking.create: agent paused',
    );
    expect(skipped('Something else.', { toolCalls })).toBe(
      'Front desk stopped a turn after calling stays.availability.check, then stays.booking.create',
    );
  });

  it('does not name a call that never reached the tool', () => {
    const toolCalls = [call('stays.booking.create', { outcome: 'failed', code: 'not_called' })];
    expect(skipped(reasons.deleted, { toolCalls })).toBe(
      'Front desk skipped a turn: agent deleted',
    );
  });
});
