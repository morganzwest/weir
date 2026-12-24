import { describe, expect, it } from 'vitest';
import {
  apiLedgerListQuerySchema,
  apiRunListQuerySchema,
  decodeSeqCursor,
  decodeTimeCursor,
  encodeSeqCursor,
  encodeTimeCursor,
} from './api-v1';

const RUN = 'run_01kbqz3t5ee8j9w0r5w1y2z3a4';

describe('v1 cursors (D-161)', () => {
  it('round-trips a newest-first position, Postgres or ISO instants', () => {
    for (const t of ['2026-12-06 10:11:12.123456+00', '2026-12-06T10:11:12.123Z']) {
      const cursor = encodeTimeCursor({ t, id: RUN });
      expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeTimeCursor(cursor, 'run')).toEqual({ t, id: RUN });
    }
  });

  it('refuses cursors for another prefix, edited or garbage cursors', () => {
    const cursor = encodeTimeCursor({ t: '2026-12-06T10:11:12Z', id: RUN });
    expect(decodeTimeCursor(cursor, 'apr')).toBeNull();
    expect(decodeTimeCursor('not a cursor', 'run')).toBeNull();
    expect(decodeTimeCursor(btoa('["x","run_1"]'), 'run')).toBeNull();
    expect(decodeTimeCursor(encodeSeqCursor(4), 'run')).toBeNull();
  });

  it('round-trips ledger positions', () => {
    expect(decodeSeqCursor(encodeSeqCursor(1234))).toBe(1234);
    expect(decodeSeqCursor('%%%')).toBeNull();
    expect(decodeSeqCursor(encodeTimeCursor({ t: '2026-12-06T10:11:12Z', id: RUN }))).toBeNull();
  });
});

describe('v1 list queries', () => {
  it('defaults and coerces query strings', () => {
    expect(apiRunListQuerySchema.parse({})).toEqual({ test: false, limit: 50 });
    expect(apiRunListQuerySchema.parse({ limit: '10', test: 'true', status: 'failed' })).toEqual({
      test: true,
      limit: 10,
      status: 'failed',
    });
    expect(apiRunListQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
    expect(apiRunListQuerySchema.safeParse({ status: 'done' }).success).toBe(false);
    expect(apiRunListQuerySchema.safeParse({ extra: '1' }).success).toBe(false);
  });

  it('checks ledger types and correlation IDs', () => {
    expect(apiLedgerListQuerySchema.safeParse({ type: 'run.completed' }).success).toBe(true);
    expect(apiLedgerListQuerySchema.safeParse({ type: 'Run' }).success).toBe(false);
    expect(apiLedgerListQuerySchema.safeParse({ correlationId: 'evt_1' }).success).toBe(false);
  });
});
