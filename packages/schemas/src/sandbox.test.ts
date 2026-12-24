import { describe, expect, it } from 'vitest';
import {
  SANDBOX_MEMORY_MAX_MB,
  SANDBOX_SOURCE_MAX_BYTES,
  SANDBOX_TIMEOUT_MAX_MS,
  sandboxCallbackRequestSchema,
  sandboxExecuteRequestSchema,
  sandboxExecuteResponseSchema,
  sandboxFetchRequestSchema,
} from './sandbox';

const input = { event: { id: 'evt_1' }, steps: {}, run: { id: 'run_1' } };
const source = 'export default async () => ({ ok: true });';

describe('sandbox execute request (SPEC §7.5)', () => {
  it('defaults to the SPEC limits: 10 s and 128 MB', () => {
    const parsed = sandboxExecuteRequestSchema.parse({ source, input });
    expect(parsed.timeoutMs).toBe(SANDBOX_TIMEOUT_MAX_MS);
    expect(parsed.memoryMb).toBe(SANDBOX_MEMORY_MAX_MB);
    expect(parsed.capability).toBeUndefined();
  });

  it('refuses limits above the SPEC maximums', () => {
    expect(
      sandboxExecuteRequestSchema.safeParse({ source, input, timeoutMs: 10_001 }).success,
    ).toBe(false);
    expect(sandboxExecuteRequestSchema.safeParse({ source, input, memoryMb: 129 }).success).toBe(
      false,
    );
    expect(sandboxExecuteRequestSchema.safeParse({ source, input, memoryMb: 4 }).success).toBe(
      false,
    );
  });

  it('refuses empty and oversized source, counting UTF-8 bytes', () => {
    expect(sandboxExecuteRequestSchema.safeParse({ source: '', input }).success).toBe(false);
    const multiByte = '£'.repeat(SANDBOX_SOURCE_MAX_BYTES / 2 + 1);
    expect(multiByte.length).toBeLessThan(SANDBOX_SOURCE_MAX_BYTES);
    expect(sandboxExecuteRequestSchema.safeParse({ source: multiByte, input }).success).toBe(false);
  });

  it('refuses unknown fields so typos never pass silently', () => {
    expect(sandboxExecuteRequestSchema.safeParse({ source, input, timeout: 5 }).success).toBe(
      false,
    );
    expect(
      sandboxExecuteRequestSchema.safeParse({ source, input: { ...input, extra: 1 } }).success,
    ).toBe(false);
  });

  it('accepts a capability with an http callback and refuses other schemes', () => {
    const capability = {
      callbackUrl: 'http://engine:3002/sandbox/fetch',
      token: 'cap_0123456789abcdef',
      connectionIds: ['con_pms'],
    };
    expect(sandboxExecuteRequestSchema.parse({ source, input, capability }).capability).toEqual(
      capability,
    );
    expect(
      sandboxExecuteRequestSchema.safeParse({
        source,
        input,
        capability: { ...capability, callbackUrl: 'file:///etc/passwd' },
      }).success,
    ).toBe(false);
    expect(
      sandboxExecuteRequestSchema.safeParse({
        source,
        input,
        capability: { ...capability, token: 'short' },
      }).success,
    ).toBe(false);
  });
});

describe('sandbox execute response', () => {
  it('is ok with a value or not ok with an error', () => {
    expect(
      sandboxExecuteResponseSchema.parse({ ok: true, value: { a: 1 }, logs: [], durationMs: 3 }),
    ).toMatchObject({ ok: true });
    expect(
      sandboxExecuteResponseSchema.parse({
        ok: false,
        error: { code: 'timeout', message: 'Timed out' },
        logs: [{ level: 'info', message: 'hi', atMs: 0 }],
        durationMs: 10_000,
      }),
    ).toMatchObject({ ok: false, error: { code: 'timeout' } });
    expect(
      sandboxExecuteResponseSchema.safeParse({
        ok: false,
        error: { code: 'nope', message: '' },
        logs: [],
        durationMs: 0,
      }).success,
    ).toBe(false);
  });
});

describe('weir.fetch request', () => {
  it('defaults to GET / on the connection', () => {
    expect(sandboxFetchRequestSchema.parse({})).toEqual({ method: 'GET', path: '/' });
  });

  it('only accepts paths relative to the connection', () => {
    for (const path of ['https://evil.example/x', '//evil.example/x', 'reservations', '']) {
      expect(sandboxFetchRequestSchema.safeParse({ path }).success, path).toBe(false);
    }
    expect(sandboxFetchRequestSchema.parse({ path: '/v1/reservations/42' }).path).toBe(
      '/v1/reservations/42',
    );
  });

  it('refuses unknown methods, bad header names and too many headers', () => {
    expect(sandboxFetchRequestSchema.safeParse({ method: 'TRACE' }).success).toBe(false);
    expect(sandboxFetchRequestSchema.safeParse({ headers: { 'bad header': 'x' } }).success).toBe(
      false,
    );
    const headers = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`x-h${i}`, 'v']));
    expect(sandboxFetchRequestSchema.safeParse({ headers }).success).toBe(false);
  });

  it('wraps the request with its connection for the callback', () => {
    expect(
      sandboxCallbackRequestSchema.parse({
        connectionId: 'con_pms',
        request: { method: 'POST', path: '/x', body: { a: 1 } },
      }),
    ).toEqual({ connectionId: 'con_pms', request: { method: 'POST', path: '/x', body: { a: 1 } } });
    expect(sandboxCallbackRequestSchema.safeParse({ connectionId: '', request: {} }).success).toBe(
      false,
    );
  });
});
