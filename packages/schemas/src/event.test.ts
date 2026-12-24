import { describe, expect, it } from 'vitest';
import {
  EVENT_NAME_MAX_LENGTH,
  eventMetaSchema,
  eventNameSchema,
  eventSourceSchema,
  GATEWAY_CHECK_NAMES,
  idempotencyKeySchema,
  typeIdString,
  weirEventSchema,
  workspaceChannel,
} from './event';

const EVT = 'evt_01h455vb4pex5vsknk084sn02q';

describe('event names (FR-21)', () => {
  it.each(['guest.checkin', 'guest.checkin.early_request', 'a.b', 'v2.order_1.created'])(
    'accepts %s',
    (name) => {
      expect(eventNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it.each([
    'guest',
    'Guest.checkin',
    'guest..checkin',
    '.guest',
    'guest.',
    'guest-checkin.x',
    'guest.check in',
    '',
  ])('refuses %j', (name) => {
    expect(eventNameSchema.safeParse(name).success).toBe(false);
  });

  it('refuses names longer than the limit', () => {
    const name = `a.${'b'.repeat(EVENT_NAME_MAX_LENGTH)}`;
    expect(eventNameSchema.safeParse(name).success).toBe(false);
  });
});

describe('gateway check order (FR-22)', () => {
  it('lists the eight checks in SPEC order', () => {
    expect(GATEWAY_CHECK_NAMES).toEqual([
      'Authentication',
      'Schema',
      'Permission',
      'Budget',
      'Rate limit',
      'Hop limit',
      'Agent chain',
      'Idempotency',
    ]);
  });
});

describe('idempotency keys (D-06)', () => {
  it('accepts printable keys up to 255 characters', () => {
    expect(idempotencyKeySchema.safeParse('AA-24811:early').success).toBe(true);
    expect(idempotencyKeySchema.safeParse('k'.repeat(255)).success).toBe(true);
  });

  it('refuses empty, long, non-ASCII and reserved-prefix keys', () => {
    for (const key of ['', 'k'.repeat(256), 'clé', 'line\nbreak', 'drv:webhook:x']) {
      expect(idempotencyKeySchema.safeParse(key).success).toBe(false);
    }
  });
});

describe('event source and meta', () => {
  it('requires a known kind and a label', () => {
    expect(eventSourceSchema.safeParse({ kind: 'human', label: 'Sam' }).success).toBe(true);
    expect(eventSourceSchema.safeParse({ kind: 'robot', label: 'Sam' }).success).toBe(false);
    expect(eventSourceSchema.safeParse({ kind: 'api', label: '  ' }).success).toBe(false);
    expect(eventSourceSchema.safeParse({ kind: 'api', label: 'x', extra: 1 }).success).toBe(false);
  });

  it('accepts only the SPEC meta keys with typed IDs', () => {
    expect(eventMetaSchema.safeParse({ replayOf: EVT }).success).toBe(true);
    expect(eventMetaSchema.safeParse({ replayOf: 'evt_nope' }).success).toBe(false);
    expect(eventMetaSchema.safeParse({ intent: 'x' }).success).toBe(false);
  });
});

describe('envelope (SPEC §6.2)', () => {
  it('parses a stored event', () => {
    const event = {
      id: EVT,
      orgId: 'org_01h455vb4pex5vsknk084sn02q',
      workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
      ts: '2026-12-05T10:00:00.000Z',
      name: 'guest.checkin.early_request',
      data: { reservationId: 'AA-24811' },
      source: { kind: 'api', id: 'key_01h455vb4pex5vsknk084sn02q', label: 'PMS' },
      correlationId: 'cor_01h455vb4pex5vsknk084sn02q',
      causationId: null,
      hop: 0,
      status: 'accepted',
      reason: null,
      checks: GATEWAY_CHECK_NAMES.map((k) => ({ k, ok: true, d: 'ok' })),
      contractId: null,
      contractVersion: null,
      idempotencyKey: null,
      test: false,
      meta: {},
    };
    expect(weirEventSchema.parse(event)).toEqual(event);
    expect(weirEventSchema.safeParse({ ...event, hop: -1 }).success).toBe(false);
  });
});

describe('helpers', () => {
  it('builds TypeID validators and workspace channels', () => {
    expect(typeIdString('evt').safeParse(EVT).success).toBe(true);
    expect(typeIdString('run').safeParse(EVT).success).toBe(false);
    expect(workspaceChannel('ws_1')).toBe('ws:ws_1');
  });
});
