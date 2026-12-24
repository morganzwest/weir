import { describe, expect, it } from 'vitest';
import { LEDGER_ENTRY_TYPES } from './ledger';
import {
  DEFAULT_LEDGER_VIEW,
  hasLedgerFilters,
  LEDGER_SEARCH_MAX_LENGTH,
  LEDGER_TYPE_GROUPS,
  type LedgerView,
  ledgerExportLine,
  ledgerLikePattern,
  ledgerSearchSeq,
  ledgerTypeGroupOf,
  ledgerVerifyMessageSchema,
  ledgerViewToSearchParams,
  parseLedgerView,
} from './ledger-view';

describe('ledger type groups', () => {
  it('puts every entry type in exactly one group', () => {
    const grouped = LEDGER_TYPE_GROUPS.flatMap((group) => [...group.types]);
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...grouped].sort()).toEqual([...LEDGER_ENTRY_TYPES].sort());
  });

  it('keeps the prototype labels and order, then the integrity group', () => {
    expect(LEDGER_TYPE_GROUPS.map((group) => group.label)).toEqual([
      'Events',
      'Runs and steps',
      'Agents',
      'People',
      'Configuration',
      'Privacy',
      'Integrity',
    ]);
  });

  it('finds the group of a type', () => {
    expect(ledgerTypeGroupOf('event.blocked')).toBe('events');
    expect(ledgerTypeGroupOf('step.retry')).toBe('runs');
    expect(ledgerTypeGroupOf('approval.granted')).toBe('people');
    expect(ledgerTypeGroupOf('key.created')).toBe('configuration');
    expect(ledgerTypeGroupOf('ledger.exported')).toBe('privacy');
    expect(ledgerTypeGroupOf('ledger.verified')).toBe('integrity');
    expect(ledgerTypeGroupOf('nothing.here')).toBeNull();
  });
});

describe('ledger view in the URL', () => {
  it('reads search, type group and cursor from search params', () => {
    const view = parseLedgerView(new URLSearchParams('q=+cor_1+&type=people&before=120&entry=7'));
    expect(view).toEqual({ q: 'cor_1', type: 'people', before: 120, after: null, entry: 7 });
  });

  it('reads the record Next.js passes to pages', () => {
    expect(parseLedgerView({ q: ['a', 'b'], after: '3' })).toEqual({
      ...DEFAULT_LEDGER_VIEW,
      q: 'a',
      after: 3,
    });
  });

  it('falls back to defaults for invalid values', () => {
    expect(
      parseLedgerView(new URLSearchParams('type=nope&before=-1&after=1.5&entry=0x10')),
    ).toEqual(DEFAULT_LEDGER_VIEW);
    expect(parseLedgerView(new URLSearchParams('before=99999999999999999999'))).toEqual(
      DEFAULT_LEDGER_VIEW,
    );
  });

  it('keeps one cursor when both are given (older wins)', () => {
    expect(parseLedgerView(new URLSearchParams('before=5&after=2'))).toMatchObject({
      before: 5,
      after: null,
    });
  });

  it('caps the search length', () => {
    const long = 'x'.repeat(LEDGER_SEARCH_MAX_LENGTH + 50);
    expect(parseLedgerView({ q: long }).q).toHaveLength(LEDGER_SEARCH_MAX_LENGTH);
  });

  it('writes only what differs from the default, in a stable order', () => {
    expect(ledgerViewToSearchParams(DEFAULT_LEDGER_VIEW).toString()).toBe('');
    expect(
      ledgerViewToSearchParams({
        q: 'a b',
        type: 'events',
        before: 9,
        after: null,
        entry: 4,
      }).toString(),
    ).toBe('q=a+b&type=events&before=9&entry=4');
  });

  it('round-trips', () => {
    const view = { q: 'hash', type: 'privacy' as const, before: null, after: 40, entry: null };
    expect(parseLedgerView(ledgerViewToSearchParams(view))).toEqual(view);
  });

  it('says whether search or type is set', () => {
    expect(hasLedgerFilters(DEFAULT_LEDGER_VIEW)).toBe(false);
    const paged: LedgerView = { ...DEFAULT_LEDGER_VIEW, before: 4 };
    expect(hasLedgerFilters(paged)).toBe(false);
    expect(hasLedgerFilters({ ...DEFAULT_LEDGER_VIEW, q: 'x' })).toBe(true);
    expect(hasLedgerFilters({ ...DEFAULT_LEDGER_VIEW, type: 'agents' })).toBe(true);
  });
});

describe('ledger search helpers', () => {
  it('escapes LIKE wildcards', () => {
    expect(ledgerLikePattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });

  it('reads an entry number from the search', () => {
    expect(ledgerSearchSeq('42')).toBe(42);
    expect(ledgerSearchSeq('#42')).toBe(42);
    expect(ledgerSearchSeq('4 2')).toBeNull();
    expect(ledgerSearchSeq('0')).toBeNull();
    expect(ledgerSearchSeq('cor_1')).toBeNull();
    expect(ledgerSearchSeq('99999999999999999999')).toBeNull();
  });
});

describe('ledger export line', () => {
  it('keeps the chain fields and leaves the payload out', () => {
    const line = ledgerExportLine({
      orgId: 'org_1',
      workspaceId: 'ws_1',
      seq: 3,
      ts: '2026-12-05T10:00:00.123Z',
      type: 'event.received',
      actor: { kind: 'api', id: 'key_1', label: 'Key' },
      subject: { kind: 'event', id: 'evt_1' },
      correlationId: null,
      summary: 'Event received',
      payload: { guest: 'Zoë' },
      payloadHash: 'a'.repeat(64),
      prevHash: 'b'.repeat(64),
      hash: 'c'.repeat(64),
      redacted: false,
    });
    expect(Object.keys(line)).toEqual([
      'seq',
      'ts',
      'type',
      'actor',
      'subject',
      'correlationId',
      'summary',
      'payloadHash',
      'prevHash',
      'hash',
      'redacted',
    ]);
    expect(JSON.stringify(line)).not.toContain('Zoë');
  });
});

describe('verify stream messages', () => {
  it('accepts progress, result and error lines', () => {
    expect(ledgerVerifyMessageSchema.parse({ kind: 'progress', checked: 5, total: 9 }).kind).toBe(
      'progress',
    );
    expect(
      ledgerVerifyMessageSchema.parse({
        kind: 'result',
        result: {
          ok: true,
          count: 0,
          failures: 0,
          head: null,
          headSeq: null,
          anchor: null,
          firstBreak: null,
        },
        recordedSeq: 1,
        checkedAt: '2026-12-05T10:00:00.000Z',
      }).kind,
    ).toBe('result');
    expect(ledgerVerifyMessageSchema.parse({ kind: 'error', title: 'x', detail: 'y' }).kind).toBe(
      'error',
    );
    expect(ledgerVerifyMessageSchema.safeParse({ kind: 'progress' }).success).toBe(false);
  });
});
