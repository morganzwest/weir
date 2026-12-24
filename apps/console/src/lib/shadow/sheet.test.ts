import type { ShadowExchangeView, ShadowRunView } from '@weir/core';
import { type ShadowResult, shadowTally } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  shadowCallLine,
  shadowDateRange,
  shadowFooterMeta,
  shadowHref,
  shadowLiveRefs,
  shadowPassages,
  shadowSubline,
  shadowTiles,
  shadowVersionChoice,
  shadowVersionOptions,
  shadowWhen,
} from './sheet';

// D-320: the Shadow sheet's link, header, summary tiles and reply details.

const result = (patch: Partial<ShadowResult> = {}): ShadowResult => ({
  index: 0,
  status: 'done',
  action: 'answered',
  reply: 'Please restart the router.',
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
  tokensIn: 10,
  tokensOut: 5,
  costMicroPence: 100,
  costUnknown: false,
  reason: null,
  ...patch,
});

const exchange = (index: number, patch: Partial<ShadowExchangeView> = {}): ShadowExchangeView => ({
  index,
  guest: { text: `Guest ${index}`, at: '2026-12-12T23:28:00.000Z' },
  team: { text: 'Team reply', at: '2026-12-13T00:40:00.000Z', author: 'Priya Shah' },
  result: result({ index }),
  ...patch,
});

describe('shadowHref', () => {
  it('opens and closes the sheet, keeping other parameters', () => {
    expect(shadowHref('/acme/ws_1/handoffs', 'status=open', 'shr_1')).toBe(
      '/acme/ws_1/handoffs?status=open&shadow=shr_1',
    );
    expect(shadowHref('/acme/ws_1/handoffs', 'status=open&shadow=shr_1', null)).toBe(
      '/acme/ws_1/handoffs?status=open',
    );
    expect(shadowHref('/a', 'shadow=shr_1', null)).toBe('/a');
  });
});

describe('shadowTiles', () => {
  it('summarises verdicts, the first hand-off and the first reply speed', () => {
    const exchanges = [
      exchange(0, { result: result({ index: 0, verdict: 'better', why: 'Answered sooner.' }) }),
      exchange(1),
      exchange(2, { result: result({ index: 2, verdict: 'worse', why: 'Missed the fee.' }) }),
      exchange(3, {
        team: null,
        result: result({ index: 3, verdict: 'handoff', action: 'handed_off' }),
      }),
    ];
    const tally = shadowTally(exchanges.flatMap((e) => (e.result ? [e.result] : [])));
    const tiles = shadowTiles({ tally, total: 4, exchanges });
    expect(tiles.map((t) => [t.label, t.value, t.note])).toEqual([
      ['Same as the team', '1 of 4', 'Matching facts and next step'],
      ['Agent better', '1', 'Answered sooner.'],
      ['Agent worse', '1', 'Missed the fee.'],
      ['Would have handed off', 'Message 4', '1 of 4 replies would have handed off'],
      ['First reply', '4 s', 'Team: 1 h 12 min'],
    ]);
  });

  it('reads well before any reply is written', () => {
    const exchanges = [exchange(0, { result: null })];
    const tiles = shadowTiles({ tally: shadowTally([]), total: 1, exchanges });
    expect(tiles.map((t) => t.value)).toEqual(['0 of 1', '0', '0', 'No', 'Not yet']);
    expect(tiles[1]?.note).toBe('None this time');
    expect(tiles[3]?.note).toBe('It answered every message itself');
  });
});

describe('header', () => {
  it('names the ticket, guest, handler, count and dates', () => {
    expect(
      shadowSubline(
        {
          ticketId: '20000000013',
          threadId: '9',
          guestName: 'Sofie L.',
          handledBy: 'Priya Shah',
          total: 4,
          firstAt: '2026-12-12T23:28:00.000Z',
          lastAt: '2026-12-13T10:05:00.000Z',
        },
        'Europe/London',
      ),
    ).toEqual([
      'HubSpot ticket 20000000013',
      'Sofie L.',
      'handled by Priya Shah',
      '4 guest messages, 12 to 13 Dec',
    ]);
    expect(
      shadowSubline(
        {
          ticketId: null,
          threadId: '9',
          guestName: null,
          handledBy: null,
          total: 1,
          firstAt: null,
          lastAt: null,
        },
        'UTC',
      ),
    ).toEqual(['HubSpot conversation 9', '1 guest message']);
  });

  it('formats date ranges and bubble times', () => {
    const tz = 'Europe/London';
    expect(shadowDateRange('2026-12-12T10:00:00Z', '2026-12-12T11:00:00Z', tz)).toBe('12 Dec');
    expect(shadowDateRange('2026-11-30T10:00:00Z', '2026-12-02T11:00:00Z', tz)).toBe(
      '30 Nov to 2 Dec',
    );
    expect(shadowWhen('2026-12-12T23:28:00Z', tz)).toBe('Sat 23:28');
  });
});

describe('reply details', () => {
  it('numbers the passages read and lists live records', () => {
    const retrieved = [
      {
        kind: 'chunk' as const,
        chunkId: 'chk_1',
        sourceId: 'ks_1',
        title: 'Wifi',
        score: 0.8,
        text: 'Restart the router.',
        sourceName: 'House guide',
        documentTitle: 'Guide',
      },
      { kind: 'live' as const, sourceId: 'ks_2', ref: 'live:AA-1' },
      { kind: 'chunk' as const, chunkId: 'chk_2', sourceId: 'ks_1', title: 'Fees', score: 0.5 },
    ];
    expect(shadowPassages(retrieved).map((p) => [p.n, p.title, p.textFrom])).toEqual([
      [1, 'Wifi', 'turn'],
      [2, 'Fees', null],
    ]);
    expect(shadowLiveRefs(retrieved)).toEqual(['live:AA-1']);
  });

  it('says what a tool choice would have done', () => {
    expect(shadowCallLine(result())).toBeNull();
    expect(
      shadowCallLine(
        result({ action: 'called_contract', call: { contract: 'visit.book', ran: false } }),
      ),
    ).toBe('Would have called visit.book');
    expect(
      shadowCallLine(
        result({ action: 'called_contract', call: { contract: 'booking.read', ran: true } }),
      ),
    ).toBe('Read booking.read (read-only)');
    expect(
      shadowCallLine(
        result({
          action: 'blocked',
          call: { contract: 'visit.book', ran: false },
          blockedReason: 'visit.book is not granted to this agent.',
        }),
      ),
    ).toMatch(/^Would have called visit\.book, but the gateway would refuse it/);
    expect(
      shadowCallLine(
        result({ action: 'handed_off', call: { contract: 'conversation.handoff', ran: false } }),
      ),
    ).toBeNull();
  });

  it('builds the footer and the version picker', () => {
    const run = {
      costMicroPence: 11_200_000,
      tally: shadowTally([result(), result({ index: 1 })]),
    } as Pick<ShadowRunView, 'costMicroPence' | 'tally'>;
    expect(shadowFooterMeta(run)).toBe('£0.1120 · 2 turns · ledger: agent.shadow_ran');
    expect(shadowVersionOptions(17, [{ version: 16 }, { version: 17 }])).toEqual([
      { value: '17', label: 'v17 (live)' },
      { value: '16', label: 'v16' },
    ]);
    expect(shadowVersionOptions(null, [])).toEqual([{ value: 'live', label: 'Live' }]);
  });

  it('D-322: offers the draft first, as the next version', () => {
    expect(shadowVersionOptions(17, [{ version: 17 }], true)).toEqual([
      { value: 'draft', label: 'v18 (draft)' },
      { value: '17', label: 'v17 (live)' },
    ]);
  });

  it('turns the picked option into the service input', () => {
    expect(shadowVersionChoice('draft', 17)).toEqual({ draft: true });
    expect(shadowVersionChoice('17', 17)).toEqual({});
    expect(shadowVersionChoice('live', 17)).toEqual({});
    expect(shadowVersionChoice('12', 17)).toEqual({ agentVersion: 12 });
  });
});
