import { describe, expect, it } from 'vitest';
import { agentTestCaseInputSchema } from './agent-tests';
import {
  formatShadowDuration,
  judgedVerdict,
  overrideShadowVerdictSchema,
  parseShadowTicketRef,
  readShadowResults,
  readShadowThread,
  SHADOW_LIMITS,
  type ShadowResult,
  type ShadowThreadMessage,
  shadowChannel,
  shadowExchanges,
  shadowGuestCount,
  shadowLedgerPayload,
  shadowLocalAt,
  shadowTally,
  shadowTestCase,
  shadowTestDraft,
  shadowVerdict,
  startShadowRunSchema,
  teamDelayMs,
} from './shadow';

// D-320: the replay slices, verdict tallies, the ledger payload and the inputs of Shadow mode.

const guest = (text: string, at: string): ShadowThreadMessage => ({
  from: 'guest',
  text,
  at,
  author: null,
});
const team = (text: string, at: string, author = 'Priya Shah'): ShadowThreadMessage => ({
  from: 'team',
  text,
  at,
  author,
});

const THREAD: ShadowThreadMessage[] = [
  guest('Wifi in 4B is down and I have a call at 8am.', '2026-12-12T23:28:00.000Z'),
  team('Please switch the router off and on.', '2026-12-13T00:40:00.000Z'),
  guest('Done that twice, still red.', '2026-12-13T00:52:00.000Z'),
  team('Thanks for trying.', '2026-12-13T00:55:00.000Z'),
  team('Our engineer will visit at 9am.', '2026-12-13T00:56:00.000Z'),
  guest('Is the engineer still coming?', '2026-12-13T08:10:00.000Z'),
  guest('And will I be charged?', '2026-12-13T08:11:00.000Z'),
  team('Yes, 9am. No charge.', '2026-12-13T08:14:00.000Z'),
];

const result = (patch: Partial<ShadowResult> = {}): ShadowResult => ({
  index: 0,
  status: 'done',
  action: 'answered',
  reply: 'Please switch the router off at the wall.',
  call: null,
  blockedReason: null,
  verdict: 'same',
  why: 'Same steps.',
  override: null,
  latencyMs: 4_000,
  retrieved: [],
  piiMasked: 0,
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  tokensIn: 100,
  tokensOut: 20,
  costMicroPence: 1_000,
  costUnknown: false,
  reason: null,
  ...patch,
});

describe('shadowExchanges (replay fairness)', () => {
  it('makes one exchange per guest message with the team replies that followed it', () => {
    const exchanges = shadowExchanges(THREAD);
    expect(exchanges.map((e) => e.guest.text)).toEqual([
      'Wifi in 4B is down and I have a call at 8am.',
      'Done that twice, still red.',
      'Is the engineer still coming?',
      'And will I be charged?',
    ]);
    expect(exchanges[0]?.team).toEqual({
      text: 'Please switch the router off and on.',
      at: '2026-12-13T00:40:00.000Z',
      author: 'Priya Shah',
    });
    // Consecutive team messages are joined; the reply starts at the first.
    expect(exchanges[1]?.team?.text).toBe('Thanks for trying.\n\nOur engineer will visit at 9am.');
    expect(exchanges[1]?.team?.at).toBe('2026-12-13T00:55:00.000Z');
    // Two guest messages in a row: the first had no reply of its own.
    expect(exchanges[2]?.team).toBeNull();
    expect(exchanges[3]?.team?.text).toBe('Yes, 9am. No charge.');
  });

  it('gives each reply only the thread before its guest message, never a later team reply', () => {
    const exchanges = shadowExchanges(THREAD);
    expect(exchanges[0]?.history).toEqual([]);
    expect(exchanges[1]?.history.map((m) => m.text)).toEqual([
      'Wifi in 4B is down and I have a call at 8am.',
      'Please switch the router off and on.',
    ]);
    for (const exchange of exchanges) {
      const at = Date.parse(exchange.guest.at);
      expect(exchange.history.every((m) => Date.parse(m.at) < at)).toBe(true);
      expect(exchange.history).not.toContainEqual(exchange.guest);
    }
    // The question asked at 08:11 sees the 08:10 one but not the 08:14 answer.
    expect(exchanges[3]?.history.at(-1)?.text).toBe('Is the engineer still coming?');
  });

  it('sorts by time first, and stops at the guest message limit', () => {
    const shuffled = [THREAD[2], THREAD[0], THREAD[1]] as ShadowThreadMessage[];
    expect(shadowExchanges(shuffled)[1]?.history.map((m) => m.from)).toEqual(['guest', 'team']);
    const long = Array.from({ length: 30 }, (_, i) =>
      guest(`Message ${i}`, new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString()),
    );
    expect(shadowExchanges(long)).toHaveLength(SHADOW_LIMITS.guestMessages);
    expect(shadowGuestCount(long)).toBe(SHADOW_LIMITS.guestMessages);
    expect(shadowGuestCount(THREAD)).toBe(4);
  });

  it('reads stored threads leniently', () => {
    expect(readShadowThread([THREAD[0], { from: 'bot', text: 'x' }, null])).toEqual([THREAD[0]]);
    expect(readShadowThread('nope')).toEqual([]);
  });
});

describe('shadowTestCase', () => {
  it('replays an exchange as a valid agent test in the guest’s local time', () => {
    const [, second] = shadowExchanges(THREAD);
    if (!second) throw new Error('missing exchange');
    const test = shadowTestCase(second, {
      name: 'Shadow message 2',
      timeZone: 'Europe/London',
      channel: 'webchat',
    });
    expect(test.message).toBe('Done that twice, still red.');
    expect(test.history).toEqual([
      { from: 'guest', text: 'Wifi in 4B is down and I have a call at 8am.' },
      { from: 'agent', text: 'Please switch the router off and on.' },
    ]);
    expect(test.at).toBe('2026-12-13T00:52');
    expect(test.allowReadOnlyTools).toBe(true);
    expect(agentTestCaseInputSchema.safeParse(test).success).toBe(true);
  });

  it('keeps only the newest history messages and cuts long ones', () => {
    const thread = Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? guest('g'.repeat(3_000), new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString())
        : team('t'.repeat(3_000), new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString()),
    );
    const last = shadowExchanges(thread).at(-1);
    if (!last) throw new Error('missing exchange');
    const test = shadowTestCase(last, { name: 'Long', timeZone: 'UTC', channel: 'email' });
    expect(agentTestCaseInputSchema.safeParse(test).success).toBe(true);
    expect(test.history).toHaveLength(20);
  });

  it('local time follows summer time', () => {
    expect(shadowLocalAt('2026-07-01T12:00:00.000Z', 'Europe/London')).toBe('2026-07-01T13:00');
    expect(shadowLocalAt('2026-12-01T12:00:00.000Z', 'Europe/London')).toBe('2026-12-01T12:00');
  });

  it('maps HubSpot channel kinds', () => {
    expect(shadowChannel('email')).toBe('email');
    expect(shadowChannel('whatsapp')).toBe('whatsapp');
    expect(shadowChannel('chat')).toBe('webchat');
    expect(shadowChannel(null)).toBe('webchat');
  });

  it('drafts a test that quotes the team’s reply for the judge', () => {
    const [first, , third] = shadowExchanges(THREAD);
    if (!first || !third) throw new Error('missing exchange');
    const draft = shadowTestDraft(first, {
      ticketId: '20000000013',
      timeZone: 'Europe/London',
      channel: 'webchat',
    });
    expect(draft.name).toBe('Shadow ticket 20000000013, message 1');
    expect(draft.expect.judge).toContain('"Please switch the router off and on."');
    expect(agentTestCaseInputSchema.safeParse(draft).success).toBe(true);
    const none = shadowTestDraft(third, { ticketId: null, timeZone: 'UTC', channel: 'webchat' });
    expect(none.expect.judge).toMatch(/helpfully/);
  });
});

describe('verdicts', () => {
  it('a hand-off is always "Would have handed off"', () => {
    expect(judgedVerdict('handed_off', 'better')).toBe('handoff');
    expect(judgedVerdict('handed_off', null)).toBe('handoff');
    expect(judgedVerdict('answered', 'worse')).toBe('worse');
    expect(judgedVerdict('answered', null)).toBeNull();
  });

  it('a person’s change wins over the judge', () => {
    const override = {
      verdict: 'better' as const,
      by: 'usr_x',
      byName: 'Sam',
      at: '2026-12-13T09:00:00Z',
    };
    expect(shadowVerdict(result())).toBe('same');
    expect(shadowVerdict(result({ override }))).toBe('better');
  });

  it('tallies verdicts with overrides, errors and the first hand-off', () => {
    const tally = shadowTally([
      result({ index: 3, verdict: 'handoff', action: 'handed_off' }),
      result({ index: 0, verdict: 'better' }),
      result({
        index: 1,
        verdict: 'worse',
        override: { verdict: 'same', by: 'usr_x', byName: null, at: '2026-12-13T09:00:00Z' },
      }),
      result({ index: 2, verdict: 'handoff', action: 'handed_off' }),
      result({ index: 4, status: 'errored', verdict: null, reply: null }),
      result({ index: 5, verdict: null }),
    ]);
    expect(tally).toEqual({
      same: 1,
      better: 1,
      worse: 0,
      handoff: 2,
      done: 5,
      errored: 1,
      firstHandoff: 2,
    });
  });

  it('reads stored results in order and drops broken ones', () => {
    expect(
      readShadowResults([result({ index: 1 }), { index: 0 }, result({ index: 0 })]).map(
        (r) => r.index,
      ),
    ).toEqual([0, 1]);
  });

  it('accepts a verdict change for a message in range', () => {
    expect(overrideShadowVerdictSchema.safeParse({ index: 0, verdict: 'worse' }).success).toBe(
      true,
    );
    expect(overrideShadowVerdictSchema.safeParse({ index: 20, verdict: 'worse' }).success).toBe(
      false,
    );
    expect(overrideShadowVerdictSchema.safeParse({ index: 0, verdict: 'great' }).success).toBe(
      false,
    );
  });
});

describe('shadowLedgerPayload', () => {
  it('holds IDs, counts and cost only', () => {
    const payload = shadowLedgerPayload({
      shadowRunId: 'shr_01kc0000000000000000000000',
      agentVersion: 17,
      connectionId: 'hsc_01kc0000000000000000000000',
      ticketId: '20000000013',
      threadId: '8812',
      status: 'completed',
      guestMessages: 4,
      tally: shadowTally([result({ index: 0, verdict: 'better' }), result({ index: 1 })]),
      tokensIn: 400,
      tokensOut: 80,
      costMicroPence: 11_200_000,
    });
    expect(payload).toEqual({
      shadowRunId: 'shr_01kc0000000000000000000000',
      agentVersion: 17,
      connectionId: 'hsc_01kc0000000000000000000000',
      ticketId: '20000000013',
      threadId: '8812',
      status: 'completed',
      guestMessages: 4,
      turns: 2,
      errored: 0,
      same: 1,
      better: 1,
      worse: 0,
      handoff: 0,
      tokensIn: 400,
      tokensOut: 80,
      costMicroPence: 11_200_000,
    });
    // Only scalars: no message, reply or why can ride along.
    for (const value of Object.values(payload)) {
      expect(['string', 'number', 'object']).toContain(typeof value);
      if (typeof value === 'object') expect(value).toBeNull();
    }
  });
});

describe('parseShadowTicketRef', () => {
  it.each([
    ['20000000013', { kind: 'ticket', ticketId: '20000000013', portalId: null }],
    [
      'https://app-eu1.hubspot.com/contacts/10000001/record/0-5/20000000013',
      { kind: 'ticket', ticketId: '20000000013', portalId: '10000001' },
    ],
    [
      'https://app.hubspot.com/contacts/10000001/ticket/20000000013/',
      { kind: 'ticket', ticketId: '20000000013', portalId: '10000001' },
    ],
    [
      'https://app-eu1.hubspot.com/live-messages/10000001/inbox/9921044',
      { kind: 'thread', threadId: '9921044', portalId: '10000001' },
    ],
    ['hubspot-10000001-9921044', { kind: 'thread', threadId: '9921044', portalId: '10000001' }],
  ])('reads %s', (input, expected) => {
    expect(parseShadowTicketRef(input)).toEqual(expected);
  });

  it.each([
    '',
    'ticket 4',
    'http://app.hubspot.com/contacts/1/record/0-5/2',
    'https://evil.example/contacts/1/record/0-5/2',
    'https://app.hubspot.com/contacts/1/record/0-1/2',
  ])('refuses %s', (input) => {
    expect(parseShadowTicketRef(input)).toBeNull();
  });

  it('validates the start input', () => {
    const agentId = 'ag_01kc0000000000000000000000';
    expect(startShadowRunSchema.safeParse({ agentId, ticket: ' 42 ' }).success).toBe(true);
    expect(startShadowRunSchema.safeParse({ agentId, ticket: 'nope' }).success).toBe(false);
    expect(startShadowRunSchema.safeParse({ agentId, ticket: '42', agentVersion: 0 }).success).toBe(
      false,
    );
  });
});

describe('durations', () => {
  it.each([
    [0, '1 s'],
    [4_200, '4 s'],
    [12 * 60_000 + 5_000, '12 min'],
    [72 * 60_000, '1 h 12 min'],
    [120 * 60_000, '2 h'],
    [51 * 3_600_000, '2 d 3 h'],
  ])('%d ms reads %s', (ms, text) => {
    expect(formatShadowDuration(ms)).toBe(text);
  });

  it('measures the team’s delay from the guest message', () => {
    const [first, , third] = shadowExchanges(THREAD);
    if (!first || !third) throw new Error('missing exchange');
    expect(teamDelayMs(first)).toBe(72 * 60_000);
    expect(teamDelayMs(third)).toBeNull();
  });
});
