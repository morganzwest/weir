import { describe, expect, it } from 'vitest';
import { LEDGER_ENTRY_TYPES } from './ledger';
import {
  isLiveTopic,
  LIVE_TOPICS,
  liveMessageSchema,
  liveTopicsParamSchema,
  liveTouchSchema,
  parseLiveCursor,
  replyWake,
  topicsForLedgerType,
  touchForNotification,
} from './live';

describe('live topics', () => {
  it('maps ledger types to their topic, and every entry to the ledger topic', () => {
    expect(topicsForLedgerType('event.received')).toEqual(['events', 'ledger']);
    expect(topicsForLedgerType('event.blocked')).toEqual(['events', 'ledger']);
    expect(topicsForLedgerType('run.started')).toEqual(['runs', 'ledger']);
    expect(topicsForLedgerType('step.retry')).toEqual(['runs', 'ledger']);
    expect(topicsForLedgerType('approval.requested')).toEqual(['approvals', 'ledger']);
    expect(topicsForLedgerType('key.created')).toEqual(['ledger']);
    expect(topicsForLedgerType('nonsense')).toEqual(['ledger']);
  });

  it('puts every SPEC ledger type on the ledger topic', () => {
    for (const type of LEDGER_ENTRY_TYPES) {
      expect(topicsForLedgerType(type)).toContain('ledger');
    }
  });

  it('recognises topic names', () => {
    expect(LIVE_TOPICS.every(isLiveTopic)).toBe(true);
    expect(isLiveTopic('agents')).toBe(false);
    expect(isLiveTopic(1)).toBe(false);
  });
});

describe('topics parameter', () => {
  it('parses a comma separated list into LIVE_TOPICS order without duplicates', () => {
    expect(liveTopicsParamSchema.parse('runs, events,runs')).toEqual(['events', 'runs']);
    expect(liveTopicsParamSchema.parse('ledger')).toEqual(['ledger']);
  });

  it('refuses empty lists and unknown topics', () => {
    expect(liveTopicsParamSchema.safeParse('').success).toBe(false);
    expect(liveTopicsParamSchema.safeParse(' , ').success).toBe(false);
    expect(liveTopicsParamSchema.safeParse('events,agents').success).toBe(false);
    expect(liveTopicsParamSchema.safeParse('x'.repeat(201)).success).toBe(false);
  });
});

describe('Last-Event-ID', () => {
  it('accepts non-negative decimal integers', () => {
    expect(parseLiveCursor('0')).toBe(0);
    expect(parseLiveCursor('42')).toBe(42);
    expect(parseLiveCursor(' 7 ')).toBe(7);
    expect(parseLiveCursor('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('treats anything else as no cursor', () => {
    for (const value of [
      null,
      undefined,
      '',
      '-1',
      '01',
      '1.5',
      '1e3',
      'evt_1',
      '99999999999999999',
    ]) {
      expect(parseLiveCursor(value)).toBeNull();
    }
  });
});

describe('live message', () => {
  it('carries IDs only', () => {
    const message = liveMessageSchema.parse({
      seq: 3,
      type: 'event.received',
      subject: { kind: 'event', id: 'evt_01jd0000000000000000000000' },
      correlationId: null,
      ts: '2026-12-05T10:00:00.000Z',
    });
    expect(Object.keys(message)).toEqual(['seq', 'type', 'subject', 'correlationId', 'ts']);
  });
});

describe('touchForNotification (D-105)', () => {
  const RUN = 'run_01h455vb4pex5vsknk084sn02q';

  it('turns a run wake-up into a touch of that run on the runs topic', () => {
    expect(touchForNotification(JSON.stringify({ t: 'run', id: RUN }))).toEqual({
      topic: 'runs',
      subject: { kind: 'run', id: RUN },
    });
    expect(
      liveTouchSchema.safeParse(touchForNotification(`{"t":"run","id":"${RUN}"}`)).success,
    ).toBe(true);
  });

  it('ignores event notifications, malformed IDs and anything that is not JSON', () => {
    expect(
      touchForNotification(JSON.stringify({ t: 'event', id: 'evt_01h455vb4pex5vsknk084sn02q' })),
    ).toBeNull();
    expect(touchForNotification(JSON.stringify({ t: 'run', id: 'run_<script>' }))).toBeNull();
    expect(touchForNotification('{}')).toBeNull();
    expect(touchForNotification('not json')).toBeNull();
    expect(touchForNotification('')).toBeNull();
  });
});

describe('reply wake-ups (D-273)', () => {
  const TURN = 'turn_01h455vb4pex5vsknk084sn02q';

  it('turns a reply wake-up into a touch of the turn on the replies topic, IDs only', () => {
    const payload = replyWake(TURN);
    expect(payload).toBe(`{"t":"reply","id":"${TURN}"}`);
    // Far under the 8,000 byte NOTIFY limit, whatever the reply says.
    expect(new TextEncoder().encode(payload).length).toBeLessThan(100);
    const touch = touchForNotification(payload);
    expect(touch).toEqual({ topic: 'replies', subject: { kind: 'turn', id: TURN } });
    expect(liveTouchSchema.safeParse(touch).success).toBe(true);
    expect(isLiveTopic('replies')).toBe(true);
    expect(topicsForLedgerType('agent.turn')).toEqual(['ledger']);
  });

  it('ignores a reply wake-up that does not name a turn', () => {
    expect(
      touchForNotification(JSON.stringify({ t: 'reply', id: 'run_01h455vb4pex5vsknk084sn02q' })),
    ).toBeNull();
    expect(touchForNotification(JSON.stringify({ t: 'reply', id: TURN, text: 'Hello' }))).toEqual({
      topic: 'replies',
      subject: { kind: 'turn', id: TURN },
    });
  });
});
