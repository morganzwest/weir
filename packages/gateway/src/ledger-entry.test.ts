import { EVENT_SOURCE_KINDS, type WeirEvent } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { eventLedgerEntry } from './ledger-entry';

const base: WeirEvent = {
  id: 'evt_01h455vb4pex5vsknk084sn02q',
  orgId: 'org_01h455vb4pex5vsknk084sn02q',
  workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
  ts: '2026-12-05T10:00:00.000Z',
  name: 'guest.checkin.requested',
  data: { reservationId: 'AA-1' },
  source: { kind: 'api', id: 'key_01h455vb4pex5vsknk084sn02q', label: 'PMS' },
  correlationId: 'cor_01h455vb4pex5vsknk084sn02q',
  causationId: null,
  hop: 0,
  status: 'accepted',
  reason: null,
  checks: [
    { k: 'Authentication', ok: true, d: 'API key' },
    { k: 'Hop limit', ok: false, d: '9 of 8' },
    { k: 'Idempotency', ok: null, d: 'Skipped' },
  ],
  contractId: null,
  contractVersion: null,
  idempotencyKey: null,
  test: false,
  meta: {},
};

describe('event ledger entries (FR-23, FR-24, D-80)', () => {
  it('records an accepted event as event.received', () => {
    expect(eventLedgerEntry(base)).toEqual({
      workspaceId: base.workspaceId,
      type: 'event.received',
      actor: { kind: 'api', id: base.source.id, label: 'PMS' },
      subject: { kind: 'event', id: base.id },
      correlationId: base.correlationId,
      summary: 'guest.checkin.requested accepted from an API key',
      payload: {
        name: base.name,
        data: base.data,
        hop: 0,
        causationId: null,
        test: false,
        checks: ['Authentication: pass', 'Hop limit: fail', 'Idempotency: skipped'],
      },
    });
  });

  it('records a blocked event as event.blocked with its reason', () => {
    const reason = 'Hop limit exceeded (9 of 8): possible loop between flows or agents';
    const entry = eventLedgerEntry({ ...base, status: 'blocked', reason });
    expect(entry.type).toBe('event.blocked');
    expect(entry.summary).toBe(`guest.checkin.requested blocked: ${reason}`);
    expect(entry.payload).toMatchObject({ reason });
  });

  it('never puts the source label in the summary; a person is named only in the actor (D-76)', () => {
    const source = { kind: 'human', id: 'usr_01h455vb4pex5vsknk084sn02q', label: 'Morgan West' };
    const entry = eventLedgerEntry({ ...base, source } as WeirEvent);
    expect(entry.summary).toBe('guest.checkin.requested accepted from a person');
    expect(entry.summary).not.toContain('Morgan');
    expect(entry.actor.label).toBe('Morgan West');
    for (const kind of EVENT_SOURCE_KINDS) {
      const label = 'Sam Tester';
      expect(eventLedgerEntry({ ...base, source: { kind, label } }).summary).not.toContain(label);
    }
  });

  it('uses the source kind as actor ID when the source has none', () => {
    const entry = eventLedgerEntry({ ...base, source: { kind: 'schedule', label: 'Scheduler' } });
    expect(entry.actor).toEqual({ kind: 'schedule', id: 'schedule', label: 'Scheduler' });
  });
});
