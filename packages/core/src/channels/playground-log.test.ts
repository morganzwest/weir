import { describe, expect, it } from 'vitest';
import {
  buildPlaygroundLog,
  formatTurnCost,
  type LogTurn,
  type PlaygroundLogInput,
  STREAM_DISCARDED_COPY,
} from './playground-log';

// FR-46, prototype agents-pages §2.3, D-124: the message kinds of the Playground's log.

const EVT = 'evt_01h455vb4pex5vsknk084sn001';
const CALL = 'evt_01h455vb4pex5vsknk084sn002';
const RUN = 'run_01h455vb4pex5vsknk084sn003';
const RUN2 = 'run_01h455vb4pex5vsknk084sn004';

const at = (s: number) => `2026-12-05T10:00:${String(s).padStart(2, '0')}.000Z`;

const turn = (patch: Partial<LogTurn> = {}): LogTurn => ({
  id: 'turn_01h455vb4pex5vsknk084sn005',
  eventId: EVT,
  agentId: 'ag_01h455vb4pex5vsknk084sn006',
  agentName: 'Guest Experience',
  status: 'completed',
  action: 'called_contract',
  createdAt: at(1),
  startedAt: at(2),
  endedAt: at(5),
  chunks: [
    { title: 'Check-in policy §2.2', score: 0.912 },
    { title: 'Check-in policy §2.4', score: 0.5 },
  ],
  contractName: 'guest.checkin.early_request',
  callEventId: CALL,
  toolCalls: [],
  reason: null,
  reply: "Thanks Amelia! I've asked our operations team about checking in at 12:30.",
  model: 'claude-sonnet-5-5',
  tokens: 160,
  costMicroPence: 420_000,
  ...patch,
});

const input = (patch: Partial<PlaygroundLogInput> = {}): PlaygroundLogInput => ({
  inbound: [
    {
      id: EVT,
      ts: at(0),
      status: 'accepted',
      reason: null,
      message: 'Can we check in early at 12:30?',
      guestName: 'Amelia Hart',
    },
  ],
  turns: [turn()],
  events: [{ id: CALL, status: 'accepted', reason: null }],
  runs: [
    {
      id: RUN,
      eventId: CALL,
      flowName: 'Early check-in request',
      status: 'running',
      error: null,
      createdAt: at(4),
      endedAt: null,
    },
  ],
  approvals: [],
  runMessages: [],
  ...patch,
});

function firstInbound() {
  const [first] = input().inbound;
  if (!first) throw new Error('fixture has no inbound event');
  return first;
}

function firstRun() {
  const [first] = input().runs;
  if (!first) throw new Error('fixture has no run');
  return first;
}

describe('Playground log', () => {
  it('links each turn item to its turn and lists the passages it read (D-317)', () => {
    const log = buildPlaygroundLog(
      input({
        turns: [
          turn({
            chunks: [
              {
                title: 'Check-in policy §2.2',
                score: 0.912,
                chunkId: 'chk_01h455vb4pex5vsknk084sn007',
                sourceName: 'Check-in policy',
                documentTitle: 'Check-in',
                text: 'Early check-in from 12:00 costs £20.',
                textFrom: 'turn',
              },
              { title: 'Check-in policy §2.4', score: 0.5, text: null, textFrom: null },
            ],
            agentVersion: 4,
            provider: 'anthropic',
            tokensIn: 120,
            tokensOut: 40,
            piiMasked: 1,
            live: [{ sourceName: 'PMS', ref: 'live:AA-24811' }],
          }),
        ],
      }),
    );
    const turnId = 'turn_01h455vb4pex5vsknk084sn005';
    expect(log.items.filter((i) => i.kind !== 'user').every((i) => i.turnId === turnId)).toBe(true);
    expect(log.items[0]).not.toHaveProperty('turnId');
    expect(log.turns).toEqual([
      {
        turnId,
        agentId: 'ag_01h455vb4pex5vsknk084sn006',
        agentName: 'Guest Experience',
        agentVersion: 4,
        action: 'called_contract',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        tokensIn: 120,
        tokensOut: 40,
        costMicroPence: 420_000,
        piiMasked: 1,
        startedAt: at(2),
        endedAt: at(5),
        handedOff: false,
        passages: [
          {
            n: 1,
            title: 'Check-in policy §2.2',
            score: 0.912,
            sourceName: 'Check-in policy',
            documentTitle: 'Check-in',
            text: 'Early check-in from 12:00 costs £20.',
            textFrom: 'turn',
          },
          {
            n: 2,
            title: 'Check-in policy §2.4',
            score: 0.5,
            sourceName: null,
            documentTitle: null,
            text: null,
            textFrom: null,
          },
        ],
        live: [{ sourceName: 'PMS', ref: 'live:AA-24811' }],
      },
    ]);
  });

  it('marks a turn that handed the conversation to the team (D-317)', () => {
    const log = buildPlaygroundLog(
      input({ turns: [turn({ contractName: 'conversation.handoff', callEventId: null })] }),
    );
    expect(log.turns[0]?.handedOff).toBe(true);
  });

  it('lists no details for turns still running (D-317)', () => {
    const log = buildPlaygroundLog(input({ turns: [turn({ status: 'running', action: null })] }));
    expect(log.turns).toEqual([]);
    expect(log.typing).toBe(true);
  });

  it('shows the early check-in journey: message, retrieval, contract call, reply', () => {
    const log = buildPlaygroundLog(input());
    expect(log.typing).toBe(false);
    expect(log.items.map((i) => [i.kind, i.text])).toEqual([
      ['user', 'Can we check in early at 12:30?'],
      ['tool', 'Retrieved 2 chunks: Check-in policy §2.2 (0.91), Check-in policy §2.4 (0.50)'],
      [
        'tool',
        `Called contract guest.checkin.early_request. Gateway accepted event ${CALL} and started Early check-in request.`,
      ],
      ['bot', "Thanks Amelia! I've asked our operations team about checking in at 12:30."],
    ]);
    expect(log.items[2]).toMatchObject({
      icon: 'contract',
      link: { kind: 'run', label: 'Watch the run', runId: RUN },
    });
    expect(log.items[3]).toMatchObject({ meta: 'claude-sonnet-5-5 · 160 tokens · £0.0042' });
  });

  it('types while a turn is queued or running, and shows nothing of it yet', () => {
    const log = buildPlaygroundLog(input({ turns: [turn({ status: 'running', action: null })] }));
    expect(log.typing).toBe(true);
    expect(log.items.map((i) => i.kind)).toEqual(['user']);
  });

  it('words a contract call with no flows, a blocked call and a blocked message', () => {
    const none = buildPlaygroundLog(input({ runs: [] }));
    expect(none.items[2]?.text).toMatch(/started no flows\.$/);
    expect(none.items[2]).toMatchObject({ link: null });

    const blocked = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'blocked',
            contractName: 'booking.amend',
            reply: "I'm not able to do that here, so I've let the team know.",
            chunks: [],
          }),
        ],
        events: [
          {
            id: CALL,
            status: 'blocked',
            reason: 'Permission denied: Guest Experience is not granted booking.amend',
          },
        ],
      }),
    );
    expect(blocked.items.map((i) => i.text)).toEqual([
      'Can we check in early at 12:30?',
      'Gateway blocked booking.amend: Permission denied: Guest Experience is not granted booking.amend',
      "I'm not able to do that here, so I've let the team know.",
    ]);

    const inbound = buildPlaygroundLog(
      input({
        inbound: [
          { ...firstInbound(), status: 'blocked', reason: 'Rate limit: 600 events a minute' },
        ],
        turns: [],
      }),
    );
    expect(inbound.items[1]).toMatchObject({
      icon: 'blocked',
      text: 'Gateway blocked the message: Rate limit: 600 events a minute',
    });
  });

  it('adds approvals raised, failed runs and the Guest reply flow’s message in time order', () => {
    const log = buildPlaygroundLog(
      input({
        runs: [
          { ...firstRun(), status: 'waiting' },
          {
            id: RUN2,
            eventId: 'evt_01h455vb4pex5vsknk084sn009',
            flowName: 'Guest reply',
            status: 'failed',
            error: 'The service answered 503',
            createdAt: at(20),
            endedAt: at(30),
          },
        ],
        approvals: [{ runId: RUN, stepName: 'Duty manager sign-off', startedAt: at(10) }],
        runMessages: [
          {
            id: 'msg_01h455vb4pex5vsknk084sn010',
            runId: RUN2,
            text: 'Your room is ready.',
            sentAt: at(25),
          },
        ],
      }),
    );
    expect(log.items.slice(4).map((i) => [i.kind, i.text])).toEqual([
      [
        'tool',
        'Early check-in request is waiting for Duty manager sign-off. Approve or reject it in the approvals inbox to let the run continue.',
      ],
      ['bot', 'Your room is ready.'],
      ['tool', 'Guest reply failed: The service answered 503. You can retry it from the run page.'],
    ]);
    expect(log.items[4]).toMatchObject({ link: { kind: 'approvals', label: 'Open approvals' } });
    expect(log.items[5]).toMatchObject({
      meta: `Composed by run ${RUN2} (Guest reply) after the chain completed`,
    });
    expect(log.items[6]).toMatchObject({ link: { kind: 'run', label: 'Open', runId: RUN2 } });
  });

  it('ignores turns of other events', () => {
    const log = buildPlaygroundLog(input({ turns: [turn({ eventId: CALL })] }));
    expect(log.items.map((i) => i.kind)).toEqual(['user']);
  });

  it('says why a failed or skipped turn could not reply and marks the fallback (D-190)', () => {
    const failed = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'failed',
            chunks: [],
            contractName: null,
            callEventId: null,
            reason: 'The model provider did not answer.',
            reply: "Sorry, I can't reply right now. Please try again in a few minutes.",
            tokens: 0,
            costMicroPence: 0,
          }),
        ],
        runs: [],
      }),
    );
    expect(failed.items.slice(1)).toEqual([
      {
        kind: 'tool',
        id: 'turn_01h455vb4pex5vsknk084sn005:failed',
        ts: at(5),
        icon: 'failed',
        text: 'Guest Experience could not reply: The model provider did not answer.',
        link: null,
        turnId: 'turn_01h455vb4pex5vsknk084sn005',
      },
      {
        kind: 'bot',
        id: 'turn_01h455vb4pex5vsknk084sn005:reply',
        ts: at(5),
        text: "Sorry, I can't reply right now. Please try again in a few minutes.",
        agentName: 'Guest Experience',
        meta: 'Fallback reply',
        turnId: 'turn_01h455vb4pex5vsknk084sn005',
      },
    ]);
    const skipped = buildPlaygroundLog(
      input({
        turns: [
          turn({ action: 'skipped', chunks: [], reason: 'The agent is paused.', reply: null }),
        ],
        runs: [],
      }),
    );
    expect(skipped.items.map((i) => (i.kind === 'tool' ? i.text : i.kind))).toEqual([
      'user',
      'Guest Experience could not reply: The agent is paused.',
    ]);
  });

  it('says which rule of a Jev decided, on free checks only (D-256, D-309)', () => {
    const rule = {
      ruleId: 'late',
      position: 2,
      name: 'Late check-out',
      otherwise: false,
      action: 'reply' as const,
      warnings: [],
    };
    const replied = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'answered',
            chunks: [],
            contractName: null,
            callEventId: null,
            reply: 'Check-out is at 11.',
            model: null,
            tokens: 0,
            costMicroPence: 0,
            rule,
          }),
        ],
        runs: [],
      }),
    );
    expect(replied.items.slice(1)).toEqual([
      expect.objectContaining({
        kind: 'tool',
        icon: 'rule',
        text: 'Matched rule 2, Late check-out, and replied.',
      }),
      expect.objectContaining({
        kind: 'tool',
        icon: 'rule',
        text: 'Free checks only. Jev was not asked.',
      }),
      expect.objectContaining({
        kind: 'bot',
        text: 'Check-out is at 11.',
        meta: 'Rule 2 (Late check-out) · free checks only',
      }),
    ]);
    const nothing = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'skipped',
            chunks: [],
            contractName: null,
            callEventId: null,
            reason: 'No rule matched.',
            reply: null,
            model: null,
            tokens: 0,
            costMicroPence: 0,
            rule: { ...rule, ruleId: null, position: null, name: null, action: null },
          }),
        ],
        runs: [],
      }),
    );
    expect(nothing.items.map((i) => (i.kind === 'tool' ? i.text : i.kind))).toEqual([
      'user',
      'No rule matched, so Guest Experience did nothing.',
      'Free checks only. Jev was not asked.',
    ]);
  });

  it('says when the result of a tool call is not known (ADR 0008)', () => {
    const log = buildPlaygroundLog(
      input({
        turns: [
          turn({
            chunks: [],
            toolCalls: [
              {
                contract: 'pms.create_hold',
                version: 1,
                callEventId: null,
                kind: 'connector',
                outcome: 'unknown',
                code: 'result_unknown',
              },
            ],
          }),
        ],
        runs: [],
      }),
    );
    const texts = log.items.map((i) => (i.kind === 'tool' ? i.text : i.kind));
    expect(texts).toContain(
      'The call to pms.create_hold was interrupted, so it is not known whether it went through. It was not repeated.',
    );
  });

  it('says an LLM turn asked Jev in the turn (D-309)', () => {
    const log = buildPlaygroundLog(
      input({
        turns: [
          turn({
            chunks: [],
            contractName: null,
            callEventId: null,
            toolCalls: [
              { contract: 'jev.ask', version: 1, callEventId: null, kind: 'jev', outcome: 'ok' },
              {
                contract: 'jev.ask',
                version: 1,
                callEventId: null,
                kind: 'jev',
                outcome: 'failed',
                code: 'timeout',
              },
            ],
          }),
        ],
        runs: [],
      }),
    );
    const texts = log.items.map((i) => (i.kind === 'tool' ? i.text : i.kind));
    expect(texts).toContain('Asked Jev. Jev answered in the turn.');
    expect(texts).toContain('Asked Jev, but Jev did not answer (timeout).');
  });

  it("shows Jev's answers, the model that answered and what it cost (D-309)", () => {
    const log = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'answered',
            chunks: [],
            contractName: null,
            callEventId: null,
            reply: 'Someone is on the way.',
            model: null,
            tokens: 1200,
            costMicroPence: 4_032_000,
            rule: {
              ruleId: 'urgent',
              position: 1,
              name: 'Urgent',
              otherwise: false,
              action: 'reply' as const,
              warnings: [],
              jev: {
                model: 'jev-2026-05',
                answers: {
                  is_urgent: { type: 'noul', noul: 0.82, confidence: 0.82 },
                  kind: { type: 'choice', choice: 'repair', confidence: 0.71 },
                  severity: { type: 'score', score: 4, confidence: 0.6 },
                },
              },
            },
          }),
        ],
        runs: [],
      }),
    );
    expect(log.items.slice(1)).toEqual([
      expect.objectContaining({ text: 'Matched rule 1, Urgent, and replied.' }),
      expect.objectContaining({
        icon: 'rule',
        text: 'Jev (jev-2026-05) answered is_urgent (Yes or no): yes, 82% sure; kind (One of a list): repair, 71% sure; severity (Score): 4, 60% sure. 1200 tokens, £0.0403.',
      }),
      expect.objectContaining({
        kind: 'bot',
        meta: 'Rule 1 (Urgent) · jev-2026-05 · 1200 tokens · £0.0403',
      }),
    ]);
  });

  it('shows every tool call of a turn in order, then the reply (D-267)', () => {
    const LOOKUP = 'evt_01h455vb4pex5vsknk084sn011';
    const RATES = 'evt_01h455vb4pex5vsknk084sn012';
    const log = buildPlaygroundLog(
      input({
        turns: [
          turn({
            chunks: [],
            contractName: 'guest.checkin.early_request',
            toolCalls: [
              {
                contract: 'pms.get_availability',
                version: 1,
                callEventId: LOOKUP,
                kind: 'connector',
                outcome: 'ok',
                latencyMs: 41,
              },
              {
                contract: 'pms.get_rates',
                version: 2,
                callEventId: RATES,
                kind: 'connector',
                outcome: 'failed',
                latencyMs: 3000,
                code: 'timeout',
              },
              {
                contract: 'guest.checkin.early_request',
                version: 1,
                callEventId: CALL,
                kind: 'event',
                outcome: 'published',
              },
            ],
          }),
        ],
      }),
    );
    expect(log.items.map((i) => [i.kind, i.id.split(':').slice(1).join(':'), i.text])).toEqual([
      ['user', '', 'Can we check in early at 12:30?'],
      [
        'tool',
        'call',
        'Called pms.get_availability through its connection. The tool answered in 41 ms.',
      ],
      [
        'tool',
        'call:2',
        'Called pms.get_rates through its connection, but the tool failed (timeout).',
      ],
      [
        'tool',
        'call:3',
        `Called contract guest.checkin.early_request. Gateway accepted event ${CALL} and started Early check-in request.`,
      ],
      ['bot', 'reply', "Thanks Amelia! I've asked our operations team about checking in at 12:30."],
    ]);
    expect(log.items[2]).toMatchObject({ icon: 'failed' });
    expect(log.items[3]).toMatchObject({ link: { kind: 'run', runId: RUN } });

    const stopped = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'over_budget',
            chunks: [],
            contractName: 'pms.get_availability',
            callEventId: LOOKUP,
            reason: 'Daily budget reached.',
            reply: "I'm not able to do that here, so I've let the team know.",
            toolCalls: [
              {
                contract: 'pms.get_availability',
                version: 1,
                callEventId: LOOKUP,
                kind: 'connector',
                outcome: 'ok',
                latencyMs: 12,
              },
            ],
          }),
        ],
        events: [{ id: LOOKUP, status: 'accepted', reason: null }],
      }),
    );
    expect(stopped.items.slice(1).map((i) => i.text)).toEqual([
      'Called pms.get_availability through its connection. The tool answered in 12 ms.',
      'Guest Experience could not reply: Daily budget reached.',
      "I'm not able to do that here, so I've let the team know.",
    ]);
  });

  it('notes a reply that stopped part way before the fallback reply (D-272)', () => {
    const log = buildPlaygroundLog(
      input({
        turns: [
          turn({
            action: 'failed',
            chunks: [],
            callEventId: null,
            contractName: null,
            reason: 'Anthropic is unavailable right now. Try again in a moment.',
            reply: "Sorry, I can't reply right now. Please try again in a few minutes.",
            streamDiscarded: true,
          }),
        ],
        runs: [],
      }),
    );
    expect(log.items.map((i) => [i.kind, i.text])).toEqual([
      ['user', 'Can we check in early at 12:30?'],
      ['tool', STREAM_DISCARDED_COPY],
      [
        'tool',
        'Guest Experience could not reply: Anthropic is unavailable right now. Try again in a moment.',
      ],
      ['bot', "Sorry, I can't reply right now. Please try again in a few minutes."],
    ]);
    expect(STREAM_DISCARDED_COPY).not.toContain('—');
  });

  it('formats cost in pounds with four decimals', () => {
    expect(formatTurnCost(0)).toBe('£0.0000');
    expect(formatTurnCost(123_456_789)).toBe('£1.2346');
  });
});
