import { blankFlowDraft, type FlowDraft } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  definitionView,
  flowDiff,
  hasStepChanges,
  PUBLISH_COPY,
  parsePayload,
  parseSettingsForm,
  samplePayload,
  settingsFormErrors,
} from './publish';

function draft(): FlowDraft {
  const base = blankFlowDraft({ kind: 'event', name: 'guest.message.received' });
  return {
    ...base,
    nodes: [
      ...base.nodes,
      { id: 'n2', type: 'delay', name: 'Wait', x: 400, y: 180, cfg: { duration: '15m' } },
      { id: 'n3', type: 'emit', name: 'Tell', x: 400, y: 320, cfg: { event: 'a.b' } },
    ],
    edges: [
      { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
      { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
    ],
  };
}

describe('flowDiff (FR-66)', () => {
  it('lists added, removed, changed, connections, moves and metadata', () => {
    const live = draft();
    const next = structuredClone(live);
    next.nodes = next.nodes.filter((n) => n.id !== 'n3');
    next.edges = next.edges.filter((e) => e.to !== 'n3');
    next.nodes.push({ id: 'n4', type: 'emit', name: 'Reply', x: 0, y: 0, cfg: { event: 'c.d' } });
    const wait = next.nodes.find((n) => n.id === 'n2');
    if (!wait) throw new Error('missing');
    wait.cfg = { duration: '30m' };
    wait.x = 10;
    next.settings = { ...next.settings, retries: 5 };

    expect(flowDiff(live, next)).toEqual({
      added: ['Reply'],
      removed: ['Tell'],
      changed: ['Wait'],
      connectionsChanged: true,
      moved: 1,
      metadataChanged: true,
    });
  });

  it('ignores key order and reports no changes for the same graph', () => {
    const live = draft();
    const next = structuredClone(live);
    const emit = next.nodes[2];
    if (!emit) throw new Error('missing');
    emit.cfg = { event: 'a.b' };
    const diff = flowDiff(live, next);
    expect(hasStepChanges(diff)).toBe(false);
    expect(flowDiff(live, next, true).metadataChanged).toBe(true);
  });

  it('treats every step as added before the first publish', () => {
    const diff = flowDiff(null, draft());
    expect(diff.added).toEqual(['Event: guest.message.received', 'Wait', 'Tell']);
    expect(diff.connectionsChanged).toBe(true);
  });
});

describe('publish copy', () => {
  it('pluralises runs in flight', () => {
    expect(PUBLISH_COPY.publishNext(3, 2, 1)).toBe(
      'New runs use v3. 1 run in flight stay pinned to v2.',
    );
    expect(PUBLISH_COPY.publishNext(3, 2, 0)).toBe('New runs use v3. No runs are in flight.');
    expect(PUBLISH_COPY.validateTitle(2)).toBe('2 errors to fix');
    expect(PUBLISH_COPY.validateTitle(0)).toBe('Ready, with warnings');
  });
});

describe('test run payload (FR-67)', () => {
  it('fills contract fields by type and known names', () => {
    expect(
      samplePayload({ kind: 'contract', name: 'late_checkout', contractId: 'ctr_x' }, [
        { name: 'reservationId', type: 'string' },
        { name: 'amount', type: 'number' },
        { name: 'note', type: 'string' },
      ]),
    ).toEqual({ reservationId: 'AA-24811', amount: 160, note: 'Example note' });
  });

  it('uses the first enum option and valid ISO values for date and time formats', () => {
    expect(
      samplePayload({ kind: 'contract', name: 'late_checkout', contractId: 'ctr_x' }, [
        { name: 'tier', type: 'enum', options: ['gold', 'silver'] },
        { name: 'arrives', type: 'string', format: 'date' },
        { name: 'requestedTime', type: 'string', format: 'time' },
        { name: 'at', type: 'string', format: 'date-time' },
        { name: 'contact', type: 'string', format: 'email' },
      ]),
    ).toEqual({
      tier: 'gold',
      arrives: '2027-01-15',
      requestedTime: '12:30:00Z',
      at: '2027-01-15T12:30:00Z',
      contact: 'amelia.hart@example.com',
    });
  });

  it('uses known event samples, else a guest', () => {
    expect(samplePayload({ kind: 'event', name: 'pms.booking.created' })).toMatchObject({
      reservationId: 'AA-25901',
    });
    expect(samplePayload({ kind: 'event', name: 'x.y' })).toEqual({
      reservationId: 'AA-24811',
      guestName: 'Amelia Hart',
    });
  });

  it('parses only JSON objects', () => {
    expect(parsePayload('{"a":1}')).toEqual({ ok: true, data: { a: 1 } });
    expect(parsePayload('[1]')).toEqual({ ok: false, error: PUBLISH_COPY.notObject });
    const bad = parsePayload('{');
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/^Not valid JSON: /);
  });
});

describe('definitionView (FR-63)', () => {
  it('shows the next version and draft status while unpublished', () => {
    const base = { id: 'flw_1', name: 'F', draft: draft() };
    expect(
      definitionView({ ...base, status: 'active', currentVersion: 2, unpublished: true }),
    ).toMatchObject({ version: 3, status: 'draft' });
    expect(
      definitionView({ ...base, status: 'active', currentVersion: 2, unpublished: false }),
    ).toMatchObject({ version: 2, status: 'active' });
    expect(
      definitionView({ ...base, status: 'draft', currentVersion: null, unpublished: false }),
    ).toMatchObject({ version: 1 });
  });
});

describe('parseSettingsForm', () => {
  const form = { retries: '3', timeoutMinutes: '30', concurrency: '20', idempotency: ' event.id ' };
  it('accepts values in range and trims the key', () => {
    expect(parseSettingsForm(form)).toEqual({
      retries: 3,
      timeoutMinutes: 30,
      concurrency: 20,
      idempotency: 'event.id',
    });
  });
  it('refuses out of range values', () => {
    expect(parseSettingsForm({ ...form, retries: '11' })).toBeNull();
    expect(parseSettingsForm({ ...form, timeoutMinutes: '0' })).toBeNull();
    expect(parseSettingsForm({ ...form, concurrency: '1.5' })).toBeNull();
  });
  it('names each out of range field for the inline errors (D-197)', () => {
    expect(settingsFormErrors(form)).toEqual({});
    expect(
      settingsFormErrors({ ...form, retries: '-1', timeoutMinutes: '527041', concurrency: '5000' }),
    ).toEqual({
      retries: PUBLISH_COPY.settingsRetries,
      timeoutMinutes: PUBLISH_COPY.settingsTimeout,
      concurrency: PUBLISH_COPY.settingsConcurrency,
    });
    expect(settingsFormErrors({ ...form, idempotency: 'x'.repeat(10_000) })).toHaveProperty(
      'idempotency',
      PUBLISH_COPY.settingsIdempotency,
    );
  });
});
