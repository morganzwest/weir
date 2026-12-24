import { describe, expect, it } from 'vitest';
import {
  AGENT_TURN_COPY,
  AGENT_TURN_LIMITS,
  agentTurnJobSchema,
  agentTurnRetrievedSchema,
  agentTurnToolCallListSchema,
  conversationIdOf,
  inboundMessageOf,
  RETRIEVED_TEXT_MAX,
  readTurnToolCalls,
} from './agent-turn';

const TURN = 'turn_01h455vb4pex5vsknk084sn02q';
const AGENT = 'ag_01h455vb4pex5vsknk084sn02q';
const EVENT = 'evt_01h455vb4pex5vsknk084sn02q';

describe('agent turn schemas (D-123)', () => {
  it('accepts the job payload and nothing more', () => {
    expect(agentTurnJobSchema.parse({ turnId: TURN, agentId: AGENT, eventId: EVENT })).toEqual({
      turnId: TURN,
      agentId: AGENT,
      eventId: EVENT,
    });
    expect(
      agentTurnJobSchema.safeParse({ turnId: TURN, agentId: AGENT, eventId: EVENT, x: 1 }).success,
    ).toBe(false);
    expect(
      agentTurnJobSchema.safeParse({ turnId: AGENT, agentId: AGENT, eventId: EVENT }).success,
    ).toBe(false);
  });

  it('records chunks with scores and live records by reference', () => {
    expect(
      agentTurnRetrievedSchema.safeParse({
        kind: 'chunk',
        chunkId: 'chk_01h455vb4pex5vsknk084sn02q',
        sourceId: 'ks_01h455vb4pex5vsknk084sn02q',
        title: 'Check-in policy §2.1',
        score: 0.82,
      }).success,
    ).toBe(true);
    expect(
      agentTurnRetrievedSchema.safeParse({
        kind: 'live',
        sourceId: 'ks_01h455vb4pex5vsknk084sn02q',
        ref: 'live:AA-24811',
      }).success,
    ).toBe(true);
    expect(agentTurnRetrievedSchema.safeParse({ kind: 'chunk', score: 2 }).success).toBe(false);
  });

  it('keeps the text a chunk gave the model, its source and document (D-317)', () => {
    const chunk = {
      kind: 'chunk',
      chunkId: 'chk_01h455vb4pex5vsknk084sn02q',
      sourceId: 'ks_01h455vb4pex5vsknk084sn02q',
      title: 'Wifi not working',
      score: 1,
      text: 'Switch the router off at the wall for 30 seconds.',
      sourceName: 'Arvel out-of-hours guest answers',
      documentTitle: 'Out-of-hours answers',
    };
    expect(agentTurnRetrievedSchema.safeParse(chunk).success).toBe(true);
    expect(
      agentTurnRetrievedSchema.safeParse({ ...chunk, text: 'x'.repeat(RETRIEVED_TEXT_MAX + 1) })
        .success,
    ).toBe(false);
  });

  it('reads the conversation from meta first, then data', () => {
    expect(conversationIdOf({ data: { conversationId: 'c-data' }, meta: {} })).toBe('c-data');
    expect(
      conversationIdOf({
        data: { conversationId: 'c-data' },
        meta: { conversationId: ' c-meta ' },
      }),
    ).toBe('c-meta');
    expect(conversationIdOf({ data: { conversationId: 7 }, meta: {} })).toBeNull();
    expect(conversationIdOf({ data: { conversationId: 'x'.repeat(201) }, meta: {} })).toBeNull();
  });

  it('reads the inbound message, trimmed and cut to 4,000 characters', () => {
    expect(inboundMessageOf({ message: '  Hello  ' })).toBe('Hello');
    expect(inboundMessageOf({ message: '   ' })).toBeNull();
    expect(inboundMessageOf({ text: 'Hello' })).toBeNull();
    expect(inboundMessageOf({ message: 'x'.repeat(5000) })).toHaveLength(4000);
  });

  it('records each tool call of a turn by reference, in order (D-267)', () => {
    const call = {
      contract: 'pms.get_availability',
      version: 2,
      callEventId: EVENT,
      kind: 'connector',
      outcome: 'ok',
      latencyMs: 41,
    } as const;
    expect(agentTurnToolCallListSchema.parse([call])).toEqual([call]);
    expect(
      agentTurnToolCallListSchema.safeParse([{ ...call, args: { from: '2026-12-10' } }]).success,
    ).toBe(false);
    expect(
      agentTurnToolCallListSchema.safeParse([{ ...call, contract: 'not a contract' }]).success,
    ).toBe(false);
    expect(
      agentTurnToolCallListSchema.safeParse(
        Array.from({ length: AGENT_TURN_LIMITS.toolCalls + 1 }, () => call),
      ).success,
    ).toBe(false);
    expect(
      agentTurnToolCallListSchema.parse([
        {
          contract: 'guest.refund.requested',
          version: null,
          callEventId: null,
          kind: 'event',
          outcome: 'blocked',
        },
      ]),
    ).toHaveLength(1);
  });

  it('reads stored tool calls leniently: anything unreadable is an empty list', () => {
    expect(readTurnToolCalls(null)).toEqual([]);
    expect(readTurnToolCalls([{ contract: 7 }])).toEqual([]);
    expect(
      readTurnToolCalls([
        {
          contract: 'pms.get_availability',
          version: 1,
          callEventId: EVENT,
          kind: 'connector',
          outcome: 'failed',
          code: 'timeout',
        },
      ]),
    ).toEqual([
      {
        contract: 'pms.get_availability',
        version: 1,
        callEventId: EVENT,
        kind: 'connector',
        outcome: 'failed',
        code: 'timeout',
      },
    ]);
  });

  it('caps the tool result text of a whole turn above one result', () => {
    expect(AGENT_TURN_LIMITS.toolResultTotalChars).toBeGreaterThan(
      AGENT_TURN_LIMITS.toolResultChars,
    );
    expect(AGENT_TURN_LIMITS.toolCalls).toBe(8);
  });

  it('keeps the D-24 fallback reply verbatim and free of em dashes', () => {
    expect(AGENT_TURN_COPY.fallbackReply).toBe(
      "I'm not able to do that here, so I've let the team know.",
    );
    for (const text of [
      AGENT_TURN_COPY.fallbackReply,
      AGENT_TURN_COPY.calledReply,
      AGENT_TURN_COPY.emptyReply,
      AGENT_TURN_COPY.failedReply,
    ]) {
      expect(text).not.toContain('—');
    }
  });
});
