import type { AddressInfo } from 'node:net';
import {
  SANDBOX_REQUEST_MAX_BYTES,
  type SandboxExecuteRequest,
  sandboxExecuteResponseSchema,
} from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSecretCheck } from './auth';
import { executeStep } from './execute';
import { close, listen } from './health-server';
import { createLimiter } from './limiter';
import { createSandboxServer } from './server';

const secret = 'test-secret-0123456789-0123456789-abc';
const auth = { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
const input = { event: { id: 'evt_1' }, steps: {}, run: { id: 'run_1' } };

let gate: Promise<void> = Promise.resolve();
const seenHeaders: Record<string, string>[] = [];
const server = createSandboxServer({
  isHealthy: () => true,
  checkSecret: createSecretCheck(secret),
  limiter: createLimiter({ concurrency: 1, maxQueue: 0, maxWaitMs: 100 }),
  execute: async (request: SandboxExecuteRequest, headers) => {
    seenHeaders.push(headers);
    await gate;
    return executeStep(request);
  },
});
let base = '';

beforeAll(async () => {
  await listen(server, 0, '127.0.0.1');
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => close(server));

const post = (body: unknown, headers: Record<string, string> = auth) =>
  fetch(`${base}/execute`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('POST /execute', () => {
  it('runs code and answers with the protocol result', async () => {
    const response = await post({ source: 'export default ({ event }) => event.id;', input });
    expect(response.status).toBe(200);
    const body = sandboxExecuteResponseSchema.parse(await response.json());
    expect(body).toMatchObject({ ok: true, value: 'evt_1', logs: [] });
  });

  it('answers execution failures with 200 and ok: false', async () => {
    const response = await post({
      source: 'export default () => { while (true) {} };',
      input,
      timeoutMs: 200,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('refuses a missing or wrong secret with 401 before reading the body', async () => {
    for (const authorization of [undefined, 'Bearer wrong', `Basic ${secret}`]) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (authorization) headers.authorization = authorization;
      const response = await post({ source: 'x', input }, headers);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(response.headers.get('content-type')).toMatch(/^application\/problem\+json/);
      expect(await response.json()).toMatchObject({ code: 'unauthorized', status: 401 });
    }
  });

  it('refuses invalid JSON and protocol violations with 400 problems', async () => {
    const bad = await post('{nope');
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ code: 'invalid_request' });

    const invalid = await post({ source: 'x', input, timeoutMs: 60_000 });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      code: 'invalid_request',
      errors: [{ path: 'timeoutMs' }],
    });
  });

  it('refuses other media types with 415', async () => {
    const response = await post({ source: 'x', input }, { ...auth, 'content-type': 'text/plain' });
    expect(response.status).toBe(415);
  });

  it('refuses bodies over the request limit with 413', async () => {
    const response = await post({
      source: 'export default () => 1;',
      input: { ...input, event: { big: 'x'.repeat(SANDBOX_REQUEST_MAX_BYTES) } },
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: 'payload_too_large' });
  });

  it('answers other methods with 405', async () => {
    const response = await fetch(`${base}/execute`, { headers: auth });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
  });

  it('answers 503 busy with Retry-After when every slot is taken', async () => {
    let open = () => {};
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const first = post({ source: 'export default () => 1;', input });
    // Wait until the first request holds the only slot.
    for (let i = 0; i < 50 && seenHeaders.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const second = await post({ source: 'export default () => 2;', input });
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('1');
    expect(await second.json()).toMatchObject({ code: 'busy' });
    open();
    expect((await first).status).toBe(200);
    gate = Promise.resolve();
  });

  it('forwards the trace context to the executor for callbacks', async () => {
    seenHeaders.length = 0;
    await post(
      { source: 'export default () => 1;', input },
      { ...auth, traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
    );
    expect(seenHeaders).toEqual([
      { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' },
    ]);
  });
});

describe('GET /health', () => {
  it('still answers health checks', async () => {
    const response = await fetch(`${base}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', service: 'sandbox' });
  });
});

describe('execute failures', () => {
  it('logs only the error class and a fixed message, never the error itself (rule 8)', async () => {
    const logged: unknown[][] = [];
    const record = (...args: unknown[]) => {
      logged.push(args);
    };
    class ExecutorBroke extends Error {
      override readonly name = 'ExecutorBroke';
    }
    const failing = createSandboxServer({
      isHealthy: () => true,
      checkSecret: createSecretCheck(secret),
      limiter: createLimiter({ concurrency: 1, maxQueue: 0, maxWaitMs: 100 }),
      execute: async () => {
        throw new ExecutorBroke('jane.doe@example.com owes 1200');
      },
      logger: { info: record, warn: record } as never,
    });
    await listen(failing, 0, '127.0.0.1');
    try {
      const port = (failing.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/execute`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ source: 'export default () => 1;', input }),
      });
      expect(response.status).toBe(500);
      const failure = logged.find((args) => args[1] === 'execute request failed');
      expect(failure).toEqual([{ errorClass: 'ExecutorBroke' }, 'execute request failed']);
      expect(JSON.stringify(logged)).not.toContain('jane.doe');
    } finally {
      await close(failing);
    }
  });
});
