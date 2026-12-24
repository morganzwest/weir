import type { CorrelationId, EventId, FlowId, RunId, WorkspaceId } from '@weir/db';
import { DEFAULT_FLOW_SETTINGS, type WeirEvent } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { runIdempotencyKey, type TriggerRow, triggerMatches } from './match';

const FLOW = 'flw_01h455vb4pex5vsknk084sn02q' as FlowId;
const OTHER_FLOW = 'flw_01h455vb4pex5vsknk084sn02r' as FlowId;
const CONTRACT = 'ctr_01h455vb4pex5vsknk084sn02q';
const OTHER_CONTRACT = 'ctr_01h455vb4pex5vsknk084sn02r';
const RUN = 'run_01h455vb4pex5vsknk084sn02q' as RunId;

function event(patch: Partial<WeirEvent> = {}): WeirEvent {
  return {
    id: 'evt_01h455vb4pex5vsknk084sn02q' as EventId,
    orgId: 'org_01h455vb4pex5vsknk084sn02q',
    workspaceId: 'ws_01h455vb4pex5vsknk084sn02q' as WorkspaceId,
    ts: '2026-12-05T10:00:00.000Z',
    name: 'guest.checkout.late_request',
    data: { reservationId: 'AA-26001', requestedTime: '13:00', channel: 'WhatsApp' },
    source: { kind: 'api', id: 'key_01h455vb4pex5vsknk084sn02q', label: 'PMS' },
    correlationId: 'cor_01h455vb4pex5vsknk084sn02q' as CorrelationId,
    causationId: null,
    hop: 0,
    status: 'accepted',
    reason: null,
    checks: [],
    contractId: null,
    contractVersion: null,
    idempotencyKey: null,
    test: false,
    meta: {},
    ...patch,
  } as WeirEvent;
}

function trigger(patch: Partial<TriggerRow> = {}): TriggerRow {
  return {
    flowId: FLOW,
    kind: 'event',
    name: 'guest.checkout.late_request',
    contractId: null,
    ...patch,
  };
}

describe('triggerMatches (FR-23, D-13)', () => {
  it('matches an event trigger by name, whatever the source', () => {
    expect(triggerMatches(trigger(), event())).toBe(true);
    expect(
      triggerMatches(trigger(), event({ source: { kind: 'webhook', label: 'PMS hook' } })),
    ).toBe(true);
    expect(triggerMatches(trigger({ name: 'guest.checkin.requested' }), event())).toBe(false);
  });

  it('matches a webhook trigger only for events a webhook sent (D-13)', () => {
    const hook = trigger({ kind: 'webhook' });
    expect(triggerMatches(hook, event({ source: { kind: 'webhook', label: 'PMS hook' } }))).toBe(
      true,
    );
    expect(triggerMatches(hook, event())).toBe(false);
    expect(triggerMatches(hook, event({ source: { kind: 'human', label: 'Sam' } }))).toBe(false);
  });

  it('matches a contract trigger by contract ID when the event has one, else by name', () => {
    const contract = trigger({ kind: 'contract', contractId: CONTRACT });
    expect(triggerMatches(contract, event({ contractId: CONTRACT }))).toBe(true);
    expect(
      triggerMatches(contract, event({ contractId: CONTRACT, name: 'guest.renamed.contract' })),
    ).toBe(true);
    expect(triggerMatches(contract, event({ contractId: OTHER_CONTRACT }))).toBe(false);
    expect(triggerMatches(contract, event())).toBe(true);
    expect(triggerMatches(contract, event({ name: 'guest.other.thing' }))).toBe(false);
  });

  it('matches a schedule trigger only for its own scheduler event (D-103)', () => {
    const schedule = trigger({ kind: 'schedule', name: 'schedule.daily_digest' });
    const tick = event({
      name: 'schedule.daily_digest',
      source: { kind: 'schedule', id: FLOW, label: 'Daily digest' },
    });
    expect(triggerMatches(schedule, tick)).toBe(true);
    expect(triggerMatches(schedule, { ...tick, source: { ...tick.source, id: OTHER_FLOW } })).toBe(
      false,
    );
    expect(triggerMatches(schedule, { ...tick, source: { kind: 'human', label: 'Sam' } })).toBe(
      false,
    );
  });
});

describe('triggerMatches: Called by a flow (D-245)', () => {
  it('never matches a flow trigger by name, whatever the source', () => {
    const called = trigger({ kind: 'flow', name: 'flow.unit_check' });
    expect(triggerMatches(called, event({ name: 'flow.unit_check' }))).toBe(false);
    expect(
      triggerMatches(
        called,
        event({ name: 'flow.unit_check', source: { kind: 'flow', id: OTHER_FLOW, label: 'A' } }),
      ),
    ).toBe(false);
  });
});

describe('runIdempotencyKey (D-15, D-103)', () => {
  const run = {
    id: RUN,
    flowId: FLOW,
    flowVersion: 2,
    correlationId: 'cor_01h455vb4pex5vsknk084sn02q',
    hop: 0,
    test: false,
    startedAt: null,
  };
  const settings = (idempotency: string) => ({ ...DEFAULT_FLOW_SETTINGS, idempotency });

  it('hashes the rendered template so the key holds no business data', () => {
    const key = runIdempotencyKey(
      settings('{{ event.data.reservationId }}:{{ event.data.requestedTime }}'),
      event(),
      run,
    );
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).toBe(
      runIdempotencyKey(
        settings('{{ event.data.reservationId }}:{{ event.data.requestedTime }}'),
        event({ id: 'evt_01h455vb4pex5vsknk084sn09z' as EventId }),
        run,
      ),
    );
    expect(key).not.toBe(
      runIdempotencyKey(
        settings('{{ event.data.reservationId }}:{{ event.data.requestedTime }}'),
        event({ data: { reservationId: 'AA-26001', requestedTime: '14:00' } }),
        run,
      ),
    );
  });

  it('is off for an empty expression or an empty result', () => {
    expect(runIdempotencyKey(settings(''), event(), run)).toBeNull();
    expect(runIdempotencyKey(settings('   '), event(), run)).toBeNull();
    expect(
      runIdempotencyKey(settings('{{ event.data.blank }}'), event({ data: { blank: '' } }), run),
    ).toBeNull();
  });

  it('is off when a path is missing, so partial keys never merge unrelated requests', () => {
    expect(
      runIdempotencyKey(
        settings('{{ event.data.reservationId }}:{{ event.data.nope }}'),
        event(),
        run,
      ),
    ).toBeNull();
  });

  it('is off for replays and test traffic (D-15, D-103)', () => {
    const s = settings('{{ event.data.reservationId }}');
    expect(
      runIdempotencyKey(s, event({ meta: { replayOf: 'evt_01h455vb4pex5vsknk084sn02r' } }), run),
    ).toBeNull();
    expect(runIdempotencyKey(s, event({ test: true }), run)).toBeNull();
  });

  it('can read the run', () => {
    const key = runIdempotencyKey(settings('{{ run.flowId }}'), event(), run);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
  });
});
