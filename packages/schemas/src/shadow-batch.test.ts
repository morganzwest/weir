import { describe, expect, it } from 'vitest';
import {
  formatShare,
  parseShadowTicketList,
  readShadowBatchItems,
  type ShadowBatchRunInput,
  shadowBatchLedgerPayload,
  shadowBatchRange,
  shadowBatchSummary,
  startShadowBatchSchema,
} from './shadow-batch';

const done = (verdict: 'same' | 'better' | 'worse' | 'handoff', latencyMs = 4_000) => ({
  status: 'done' as const,
  verdict,
  override: null,
  why: `Judged ${verdict}.`,
  latencyMs,
});

const run = (id: string, patch: Partial<ShadowBatchRunInput> = {}): ShadowBatchRunInput => ({
  id,
  title: `Ticket ${id}`,
  ticketId: '1',
  status: 'completed',
  costMicroPence: 1_000,
  exchanges: [],
  ...patch,
});

describe('parseShadowTicketList', () => {
  it('splits lines, commas and spaces, drops duplicates and counts what is not a ticket', () => {
    expect(
      parseShadowTicketList(
        '20000000013\n20000000014, 20000000013\nnope https://app.hubspot.com/contacts/10000001/record/0-5/42',
      ),
    ).toEqual({
      refs: [
        '20000000013',
        '20000000014',
        'https://app.hubspot.com/contacts/10000001/record/0-5/42',
      ],
      invalid: 1,
    });
  });
});

describe('shadowBatchRange', () => {
  it('runs from the start of the first day to the end of the last, in UTC', () => {
    expect(shadowBatchRange('2026-12-01', '2026-12-02')).toEqual({
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: new Date('2026-12-02T23:59:59.999Z'),
    });
  });

  it('refuses a reversed or too long range', () => {
    expect(shadowBatchRange('2026-12-02', '2026-12-01')).toHaveProperty('error');
    expect(shadowBatchRange('2026-01-01', '2026-12-01')).toHaveProperty('error');
  });
});

describe('startShadowBatchSchema', () => {
  it('takes an inbox with a range and a count of at most 30, or a pasted list', () => {
    const agentId = 'ag_01jx0000000000000000000000';
    const inbox = {
      source: 'inbox',
      agentId,
      inboxId: '146',
      inboxName: 'Guests',
      closedFrom: '2026-12-01',
      closedTo: '2026-12-08',
      count: 30,
    };
    expect(startShadowBatchSchema.safeParse(inbox).success).toBe(true);
    expect(startShadowBatchSchema.safeParse({ ...inbox, count: 31 }).success).toBe(false);
    expect(
      startShadowBatchSchema.safeParse({ source: 'tickets', agentId, tickets: '1', draft: true })
        .success,
    ).toBe(true);
  });
});

describe('readShadowBatchItems', () => {
  it('drops items that no longer parse', () => {
    expect(
      readShadowBatchItems([
        { ref: '1', sourceRunId: null, state: 'pending', runId: null, reason: null },
        { ref: '1', state: 'lost' },
      ]),
    ).toEqual([
      { ref: '1', sourceRunId: null, state: 'pending', runId: null, reason: null, waits: 0 },
    ]);
  });
});

describe('shadowBatchSummary', () => {
  it('scores the batch from its runs: tallies, share, first reply, cost and worst first', () => {
    const runs = [
      run('shr_a', {
        exchanges: [
          {
            index: 0,
            guest: { at: '2026-12-01T10:00:00.000Z' },
            team: { at: '2026-12-01T10:30:00.000Z' },
            result: done('better', 6_000),
          },
          {
            index: 1,
            guest: { at: '2026-12-01T11:00:00.000Z' },
            team: null,
            result: done('worse'),
          },
        ],
      }),
      run('shr_b', {
        status: 'running',
        exchanges: [
          {
            index: 0,
            guest: { at: '2026-12-02T10:00:00.000Z' },
            team: { at: '2026-12-02T11:30:00.000Z' },
            result: {
              ...done('same', 2_000),
              override: { verdict: 'handoff', by: 'usr_1', byName: null, at: 'x' },
            },
          },
          { index: 1, guest: { at: '2026-12-02T12:00:00.000Z' }, team: null, result: null },
        ],
      }),
    ];
    const summary = shadowBatchSummary(runs, { total: 3, skipped: 1 });
    expect(summary.tally).toEqual({ same: 0, better: 1, worse: 1, handoff: 1 });
    expect(summary.judged).toBe(3);
    expect(summary.sameOrBetter).toBeCloseTo(1 / 3);
    expect(summary.done).toBe(2);
    expect(summary.firstReply).toEqual({ agentMs: 4_000, teamMs: 3_600_000, tickets: 2 });
    expect(summary.costMicroPence).toBe(2_000);
    expect(summary.replies.map((r) => r.verdict)).toEqual(['worse', 'handoff', 'better']);
  });

  it('has no share or first reply before any reply is judged', () => {
    const summary = shadowBatchSummary([], { total: 5, skipped: 0 });
    expect(summary.sameOrBetter).toBeNull();
    expect(summary.firstReply).toBeNull();
    expect(formatShare(summary.sameOrBetter)).toBe('No verdicts yet');
    expect(formatShare(0.834)).toBe('83%');
  });
});

describe('shadowBatchLedgerPayload', () => {
  it('carries IDs and counts only', () => {
    expect(
      shadowBatchLedgerPayload({
        batchId: 'shb_1',
        agentVersion: 4,
        draft: true,
        source: 'inbox',
        tickets: 12,
        connectionId: 'hsc_1',
        inboxId: '146',
        sourceBatchId: null,
      }),
    ).toEqual({
      batchId: 'shb_1',
      agentVersion: 4,
      draft: true,
      source: 'inbox',
      tickets: 12,
      connectionId: 'hsc_1',
      inboxId: '146',
      sourceBatchId: null,
    });
  });
});
