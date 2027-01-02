import type { ConnectionId, TenantCtx } from '@weir/db';
import { sandboxFetchRequestSchema } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { storedConnectionFetcher } from './connection-fetch';
import { type ConnectionCall, ConnectionCallError } from './connection-fetcher';
import {
  CONNECTION_COPY,
  ConnectionError,
  type ConnectionResolver,
  type ResolvedConnection,
} from './connection-store';
import { type HttpRequest, type HttpResponse, HttpTransportError } from './http/transport';
import { STEP_IDS } from './test/step-fixtures';

const SMS: ResolvedConnection = {
  id: 'conn_01h455vb4pex5vsknk084sn02q' as ConnectionId,
  name: 'SMS gateway',
  baseUrl: 'https://api.sms-gateway.example/v1',
  headers: { Authorization: 'Bearer sms_secret' },
};

const tenant: TenantCtx = {
  orgId: STEP_IDS.org,
  workspaceIds: [STEP_IDS.ws],
  actor: { kind: 'system', id: 'engine', label: 'Engine' },
};

function setup(
  options: {
    connection?: ResolvedConnection | null;
    resolveError?: Error;
    answer?: () => Promise<HttpResponse>;
  } = {},
) {
  const requests: HttpRequest[] = [];
  const lookups: unknown[] = [];
  const connections: ConnectionResolver = {
    async resolve(t, id) {
      lookups.push({ t, id });
      if (options.resolveError) throw options.resolveError;
      return options.connection === undefined ? SMS : options.connection;
    },
  };
  const fetcher = storedConnectionFetcher({
    connections,
    transport: {
      async send(request) {
        requests.push(request);
        if (options.answer) return options.answer();
        return {
          status: 202,
          headers: { 'content-type': 'application/json', 'set-cookie': 's=1', link: '<x>' },
          body: '{"queued":true}',
        };
      },
    },
  });
  return { fetcher, requests, lookups };
}

const call = (request: Record<string, unknown>, connectionId: string = SMS.id): ConnectionCall => ({
  tenant,
  runId: STEP_IDS.run,
  nodeId: 'n4',
  attempt: 1,
  connectionId,
  request: sandboxFetchRequestSchema.parse(request),
  simulate: false,
  idempotencyKey: `${STEP_IDS.run}:n4:1:abc`,
  signal: new AbortController().signal,
});

async function refusal(promise: Promise<unknown>): Promise<ConnectionCallError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConnectionCallError) return error;
    throw error;
  }
  throw new Error('Expected the call to be refused.');
}

describe('weir.fetch through stored connections (D-100, D-106)', () => {
  it('resolves the path inside the base URL and forwards credentials and the key', async () => {
    const { fetcher, requests, lookups } = setup();
    const answer = await fetcher.fetch(
      call({
        method: 'POST',
        path: '/messages',
        query: { dryRun: false, n: 2 },
        headers: { 'X-Trace': 't1' },
        body: { to: 'Cityflow Plumbing', text: 'Job WO-12345' },
      }),
    );
    expect(lookups).toEqual([{ t: { orgId: STEP_IDS.org, workspaceId: STEP_IDS.ws }, id: SMS.id }]);
    expect(requests[0]?.url.toString()).toBe(
      'https://api.sms-gateway.example/v1/messages?dryRun=false&n=2',
    );
    expect(requests[0]?.headers).toEqual({
      'X-Trace': 't1',
      Authorization: 'Bearer sms_secret',
      'User-Agent': 'Weir',
      'Idempotency-Key': `${STEP_IDS.run}:n4:1:abc`,
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({
      to: 'Cityflow Plumbing',
      text: 'Job WO-12345',
    });
    expect(answer).toEqual({
      status: 202,
      headers: { 'content-type': 'application/json', link: '<x>' },
      body: { queued: true },
    });
  });

  it("keeps the code's own idempotency key and sends text bodies as text", async () => {
    const { fetcher, requests } = setup();
    await fetcher.fetch(
      call({ method: 'PUT', path: '/x', headers: { 'Idempotency-Key': 'mine' }, body: 'hello' }),
    );
    expect(requests[0]?.headers).toMatchObject({
      'Idempotency-Key': 'mine',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    expect(requests[0]?.body).toBe('hello');
  });

  it('refuses paths that climb out of the base URL and reserved headers', async () => {
    const { fetcher, requests } = setup();
    expect((await refusal(fetcher.fetch(call({ path: '/../admin' })))).failure).toBe('refused');
    expect(
      (await refusal(fetcher.fetch(call({ path: '/a', headers: { Host: 'x' } })))).failure,
    ).toBe('refused');
    expect(requests).toHaveLength(0);
  });

  it('refuses an encoded slash or backslash in the path, which services may decode', async () => {
    const { fetcher, requests } = setup();
    for (const path of ['/..%2Fadmin', '/a%2fb', '/..%5Cadmin', '/x/%5c']) {
      expect(await refusal(fetcher.fetch(call({ path })))).toMatchObject({
        failure: 'refused',
        message:
          'The path has an encoded slash or backslash, which the SMS gateway connection does not allow.',
      });
    }
    // Encoded separators in the query are fine: they are not part of the path.
    await fetcher.fetch(call({ path: '/messages', query: { next: '/a/b' } }));
    expect(requests).toHaveLength(1);
  });

  it('maps unknown connections, unreadable credentials and transport failures', async () => {
    expect((await refusal(setup({ connection: null }).fetcher.fetch(call({})))).failure).toBe(
      'not_found',
    );
    const later = setup({
      resolveError: new ConnectionError(CONNECTION_COPY.unavailable, { retryable: true }),
    });
    expect(await refusal(later.fetcher.fetch(call({})))).toMatchObject({
      failure: 'unavailable',
      message: CONNECTION_COPY.unavailable,
    });
    const blocked = setup({
      answer: async () => {
        throw new HttpTransportError('blocked_address', 'x is not public');
      },
    });
    expect((await refusal(blocked.fetcher.fetch(call({})))).failure).toBe('refused');
    const slow = setup({
      answer: async () => {
        throw new HttpTransportError('timeout', 'slow');
      },
    });
    expect((await refusal(slow.fetcher.fetch(call({})))).failure).toBe('unavailable');
  });

  it('checks but does not send a change in a simulated test run; reads are sent (ADR 0009)', async () => {
    const { fetcher, requests } = setup();
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const answer = await fetcher.fetch({
        ...call({ method, path: '/messages' }),
        simulate: true,
      });
      expect(answer).toEqual({ status: 200, headers: {}, body: {}, simulated: true });
    }
    expect(requests).toHaveLength(0);
    const outside = call({ method: 'POST', path: '/../admin' });
    expect((await refusal(fetcher.fetch({ ...outside, simulate: true }))).failure).toBe('refused');
    const read = await fetcher.fetch({ ...call({ path: '/messages/1' }), simulate: true });
    expect(read).not.toHaveProperty('simulated');
    expect(requests).toHaveLength(1);
  });
});
