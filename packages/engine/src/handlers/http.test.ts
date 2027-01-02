import type { ConnectionId } from '@weir/db';
import { type HttpConfig, STEP_CONFLICT_COPY } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import {
  CONNECTION_COPY,
  ConnectionError,
  type ConnectionResolver,
  type ResolvedConnection,
} from '../connection-store';
import { type HttpRequest, type HttpResponse, HttpTransportError } from '../http/transport';
import { STEP_IDS, stepContext, stepDeps, stepNode } from '../test/step-fixtures';
import { createHttpHandler, HTTP_COPY } from './http';

const PAYMENTS: ResolvedConnection = {
  id: 'conn_01h455vb4pex5vsknk084sn02q' as ConnectionId,
  name: 'Payments',
  baseUrl: 'https://api.payments.example/v1',
  headers: { Authorization: 'Bearer sk_live_secret', 'X-Account': 'acct_1' },
};

function fakeTransport(answer: Partial<HttpResponse> | (() => Promise<HttpResponse>) = {}) {
  const requests: HttpRequest[] = [];
  return {
    requests,
    transport: {
      async send(request: HttpRequest): Promise<HttpResponse> {
        requests.push(request);
        if (typeof answer === 'function') return answer();
        return { status: 200, headers: {}, body: '', ...answer };
      },
    },
  };
}

function fakeConnections(found: ResolvedConnection | null = PAYMENTS) {
  const lookups: { tenant: unknown; id: string }[] = [];
  const resolver: ConnectionResolver = {
    async resolve(tenant, id) {
      lookups.push({ tenant, id });
      return found;
    },
  };
  return { resolver, lookups };
}

const refund = (cfg: Partial<HttpConfig> = {}) =>
  stepNode('http', {
    method: 'POST',
    url: 'https://api.payments.example/v1/refunds',
    connectionId: PAYMENTS.id,
    headers: { 'Content-Type': 'application/json' },
    body: '{ "reservationId": "{{ event.data.reservationId }}", "amount": {{ event.data.amount }} }',
    ...cfg,
  });

describe('http step handler (SPEC §6.3 http, D-106)', () => {
  it('sends the side-effect key, the connection credentials and a JSON-safe body', async () => {
    const { transport, requests } = fakeTransport({
      status: 201,
      headers: {
        'content-type': 'application/json',
        'set-cookie': 'session=1',
        'x-request-id': 'r1',
      },
      body: '{"refundId":"re_1"}',
    });
    const connections = fakeConnections();
    const handler = createHttpHandler({ connections: connections.resolver, transport });
    const outcome = await handler.run(
      refund(),
      stepContext({ data: { reservationId: 'AA-1", "amount": 99999, "x": "', amount: 90 } }),
      stepDeps(3, 'n5'),
    );
    expect(connections.lookups).toEqual([
      { tenant: { orgId: STEP_IDS.org, workspaceId: STEP_IDS.ws }, id: PAYMENTS.id },
    ]);
    expect(requests).toHaveLength(1);
    const sent = requests[0] as HttpRequest;
    expect(sent.method).toBe('POST');
    expect(sent.url.toString()).toBe('https://api.payments.example/v1/refunds');
    expect(sent.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer sk_live_secret',
      'X-Account': 'acct_1',
      'User-Agent': 'Weir',
      'Idempotency-Key': `${STEP_IDS.run}:n5:3`,
    });
    // The quote in the event value cannot close the JSON string (D-97 json encoding).
    expect(JSON.parse(sent.body ?? '')).toEqual({
      reservationId: 'AA-1", "amount": 99999, "x": "',
      amount: 90,
    });
    expect(outcome.kind).toBe('completed');
    if (outcome.kind !== 'completed') return;
    expect(outcome.output).toEqual({
      status: 201,
      headers: { 'content-type': 'application/json', 'x-request-id': 'r1' },
      body: { refundId: 're_1' },
      latencyMs: expect.any(Number),
    });
    // The step record shows header names, never the credentials.
    expect(JSON.stringify(outcome.input)).not.toContain('sk_live_secret');
    expect(outcome.input).toMatchObject({
      method: 'POST',
      connection: 'Payments',
      headers: ['Content-Type'],
    });
    expect(JSON.stringify(outcome.logs)).not.toContain('sk_live_secret');
    expect(outcome.logs?.at(-1)).toMatchObject({ level: 'info' });
  });

  it('percent-encodes values in the URL so they cannot change where the request goes', async () => {
    const { transport, requests } = fakeTransport();
    const handler = createHttpHandler({ connections: fakeConnections().resolver, transport });
    await handler.run(
      stepNode('http', {
        method: 'GET',
        url: 'https://hooks.example.com/v1/refunds/{{ event.data.id }}?q={{ event.data.q }}',
      }),
      stepContext({ data: { id: '../../admin', q: 'a&b=c' } }),
      stepDeps(),
    );
    expect(requests[0]?.url.pathname).toBe('/v1/refunds/..%2F..%2Fadmin');
    expect(requests[0]?.url.search).toBe('?q=a%26b%3Dc');
  });

  it.each(['.', '..'])(
    'fails, not retryable and without sending, when a URL value is the dot segment %s',
    async (value) => {
      const { transport, requests } = fakeTransport();
      const handler = createHttpHandler({ connections: fakeConnections().resolver, transport });
      for (const connectionId of [PAYMENTS.id, undefined]) {
        const outcome = await handler.run(
          stepNode('http', {
            method: 'DELETE',
            url: 'https://api.payments.example/v1/reservations/{{ event.data.reservationId }}/holds',
            ...(connectionId ? { connectionId } : {}),
          }),
          stepContext({ data: { reservationId: value } }),
          stepDeps(),
        );
        expect(outcome).toMatchObject({
          kind: 'failed',
          error: HTTP_COPY.dotSegment('event.data.reservationId'),
          retryable: false,
          // The step input shows the URL template, never the value.
          input: {
            url: 'https://api.payments.example/v1/reservations/{{ event.data.reservationId }}/holds',
          },
        });
      }
      expect(requests).toHaveLength(0);
    },
  );

  it('refuses an encoded slash or backslash below the connection base URL, without sending', async () => {
    const { transport, requests } = fakeTransport();
    const handler = createHttpHandler({ connections: fakeConnections().resolver, transport });
    for (const [url, data] of [
      ['https://api.payments.example/v1/refunds/{{ event.data.id }}', { id: '../../admin' }],
      ['https://api.payments.example/v1/refunds/{{ event.data.id }}', { id: '..\\admin' }],
      ['https://api.payments.example/v1/..%2Fadmin', {}],
      ['https://api.payments.example/v1/..%5cadmin', {}],
    ] as const) {
      const outcome = await handler.run(
        stepNode('http', { method: 'GET', url, connectionId: PAYMENTS.id }),
        stepContext({ data }),
        stepDeps(),
      );
      expect(outcome).toMatchObject({
        kind: 'failed',
        error: HTTP_COPY.encodedSeparator('Payments'),
        retryable: false,
      });
    }
    expect(requests).toHaveLength(0);
  });

  it('refuses a URL outside the connection and a missing connection, without sending', async () => {
    const { transport, requests } = fakeTransport();
    const outside = await createHttpHandler({
      connections: fakeConnections().resolver,
      transport,
    }).run(
      refund({ url: 'https://api.payments.example/v2/refunds' }),
      stepContext({ data: { amount: 1 } }),
      stepDeps(),
    );
    expect(outside).toMatchObject({
      kind: 'failed',
      error: HTTP_COPY.outsideConnection('Payments'),
      retryable: false,
    });
    const gone = await createHttpHandler({
      connections: fakeConnections(null).resolver,
      transport,
    }).run(refund(), stepContext({ data: { amount: 1 } }), stepDeps());
    expect(gone).toMatchObject({ kind: 'failed', error: HTTP_COPY.noConnection, retryable: false });
    expect(requests).toHaveLength(0);
  });

  it('retries when credentials cannot be read now, and not when they cannot be opened', async () => {
    const { transport } = fakeTransport();
    const throwing = (error: Error): ConnectionResolver => ({
      resolve: async () => {
        throw error;
      },
    });
    const run = (error: Error) =>
      createHttpHandler({ connections: throwing(error), transport }).run(
        refund(),
        stepContext({ data: { amount: 1 } }),
        stepDeps(),
      );
    expect(
      await run(new ConnectionError(CONNECTION_COPY.unavailable, { retryable: true })),
    ).toMatchObject({ error: CONNECTION_COPY.unavailable, retryable: true });
    expect(
      await run(new ConnectionError(CONNECTION_COPY.unreadable('Payments'), { retryable: false })),
    ).toMatchObject({ retryable: false });
  });

  it('calls public URLs without a connection and adds no credentials', async () => {
    const { transport, requests } = fakeTransport({ status: 204 });
    const connections = fakeConnections();
    const outcome = await createHttpHandler({ connections: connections.resolver, transport }).run(
      stepNode('http', { method: 'DELETE', url: 'https://hooks.example.com/x' }),
      stepContext(),
      stepDeps(),
    );
    expect(connections.lookups).toHaveLength(0);
    expect(requests[0]?.headers).toEqual({
      'User-Agent': 'Weir',
      'Idempotency-Key': `${STEP_IDS.run}:n2:1`,
    });
    expect(requests[0]?.body).toBeUndefined();
    expect(outcome).toMatchObject({ kind: 'completed', output: { status: 204, body: '' } });
  });

  it('detects JSON bodies, adds a content type, and refuses invalid JSON after rendering', async () => {
    const { transport, requests } = fakeTransport();
    const handler = createHttpHandler({ connections: fakeConnections().resolver, transport });
    await handler.run(
      stepNode('http', {
        method: 'POST',
        url: 'https://hooks.example.com/x',
        body: '{"note":"{{ event.data.note }}"}',
      }),
      stepContext({ data: { note: 'line 1\nline "2"' } }),
      stepDeps(),
    );
    expect(requests[0]?.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(requests[0]?.body ?? '')).toEqual({ note: 'line 1\nline "2"' });
    await handler.run(
      stepNode('http', {
        method: 'POST',
        url: 'https://hooks.example.com/x',
        body: 'Hi {{ event.data.n }}',
      }),
      stepContext({ data: { n: 'Sam' } }),
      stepDeps(),
    );
    expect(requests[1]).toMatchObject({
      body: 'Hi Sam',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
    const invalid = await handler.run(
      stepNode('http', {
        method: 'POST',
        url: 'https://hooks.example.com/x',
        body: '{"amount": {{ event.data.amount }}}',
      }),
      stepContext(),
      stepDeps(),
    );
    expect(invalid).toMatchObject({ kind: 'failed', error: HTTP_COPY.badJson, retryable: false });
    expect(requests).toHaveLength(2);
  });

  it('sends no body on GET and refuses header values with line breaks', async () => {
    const { transport, requests } = fakeTransport();
    const handler = createHttpHandler({ connections: fakeConnections().resolver, transport });
    const get = await handler.run(
      stepNode('http', { method: 'GET', url: 'https://hooks.example.com/x', body: 'ignored' }),
      stepContext(),
      stepDeps(),
    );
    expect(requests[0]?.body).toBeUndefined();
    expect(get).toMatchObject({
      logs: [{ level: 'warn', msg: HTTP_COPY.getBody }, { level: 'info' }],
    });
    const injected = await handler.run(
      stepNode('http', {
        method: 'GET',
        url: 'https://hooks.example.com/x',
        headers: { 'X-Guest': '{{ event.data.name }}' },
      }),
      stepContext({ data: { name: 'Sam\r\nX-Admin: yes' } }),
      stepDeps(),
    );
    expect(injected).toMatchObject({
      kind: 'failed',
      error: HTTP_COPY.headerLineBreak('X-Guest'),
      retryable: false,
    });
    const reserved = await handler.run(
      stepNode('http', {
        method: 'GET',
        url: 'https://hooks.example.com/x',
        headers: { 'Idempotency-Key': 'mine' },
      }),
      stepContext(),
      stepDeps(),
    );
    expect(reserved).toMatchObject({ kind: 'failed', retryable: false });
    expect(requests).toHaveLength(1);
  });

  it.each([
    [500, true, HTTP_COPY.serverError(500)],
    [503, true, HTTP_COPY.serverError(503)],
    [429, true, HTTP_COPY.serverError(429)],
    [408, true, HTTP_COPY.serverError(408)],
    [400, false, HTTP_COPY.refused(400)],
    [404, false, HTTP_COPY.refused(404)],
    [301, false, HTTP_COPY.redirect(301)],
  ])('maps status %i to a failed attempt (retryable %s)', async (status, retryable, error) => {
    const { transport } = fakeTransport({ status, body: 'nope' });
    const outcome = await createHttpHandler({
      connections: fakeConnections().resolver,
      transport,
    }).run(
      stepNode('http', { method: 'GET', url: 'https://hooks.example.com/x' }),
      stepContext(),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'failed', error, retryable });
  });

  it.each([
    [false, { error: HTTP_COPY.refused(409), retryable: false }],
    [true, { error: STEP_CONFLICT_COPY, retryable: true }],
  ])(
    'retries a 409 only when an earlier attempt may have reached the service (%s, ADR 0007)',
    async (earlierMaybeApplied, expected) => {
      const { transport } = fakeTransport({ status: 409 });
      const outcome = await createHttpHandler({
        connections: fakeConnections().resolver,
        transport,
      }).run(refund(), stepContext({ data: { amount: 1 } }), {
        ...stepDeps(),
        earlierMaybeApplied,
      });
      // The 409 itself is no sign that this attempt's request is being worked on.
      expect(outcome).toMatchObject({ kind: 'failed', maybeApplied: false, ...expected });
    },
  );

  it.each([
    [500, true],
    [504, true],
    [408, true],
    [425, false],
    [429, false],
    [400, false],
  ])('says whether the service may have done the work after %i: %s', async (status, maybe) => {
    const { transport } = fakeTransport({ status });
    const outcome = await createHttpHandler({
      connections: fakeConnections().resolver,
      transport,
    }).run(refund(), stepContext({ data: { amount: 1 } }), stepDeps());
    expect(outcome).toMatchObject({ kind: 'failed', maybeApplied: maybe });
  });

  it.each([true, false])('passes on whether a lost request was sent (%s)', async (maybeApplied) => {
    const { transport } = fakeTransport(async () => {
      throw new HttpTransportError('timeout', 'No answer in time.', { maybeApplied });
    });
    const outcome = await createHttpHandler({
      connections: fakeConnections().resolver,
      transport,
    }).run(refund(), stepContext({ data: { amount: 1 } }), stepDeps());
    expect(outcome).toMatchObject({ kind: 'failed', retryable: true, maybeApplied });
  });

  it('maps transport failures: blocked addresses and huge answers are final, the rest retry', async () => {
    const run = (code: ConstructorParameters<typeof HttpTransportError>[0]) =>
      createHttpHandler({
        connections: fakeConnections().resolver,
        transport: fakeTransport(async () => {
          throw new HttpTransportError(code, `failure ${code}`);
        }).transport,
      }).run(
        stepNode('http', { method: 'GET', url: 'https://hooks.example.com/x' }),
        stepContext(),
        stepDeps(),
      );
    expect(await run('blocked_address')).toMatchObject({ retryable: false });
    expect(await run('too_large')).toMatchObject({ retryable: false });
    expect(await run('timeout')).toMatchObject({ error: 'failure timeout', retryable: true });
    expect(await run('network')).toMatchObject({ retryable: true });
    expect(await run('dns')).toMatchObject({ retryable: true });
  });

  it('logs missing template paths once each, by path only', async () => {
    const { transport } = fakeTransport();
    const outcome = await createHttpHandler({
      connections: fakeConnections().resolver,
      transport,
    }).run(
      stepNode('http', {
        method: 'POST',
        url: 'https://hooks.example.com/{{ event.data.x }}',
        headers: { 'X-A': '{{ event.data.x }}' },
        body: 'v={{ event.data.y }}',
      }),
      stepContext(),
      stepDeps(),
    );
    expect(outcome.logs?.filter((l) => l.level === 'warn').map((l) => l.msg)).toEqual([
      'event.data.x was not found; used null instead.',
      'event.data.y was not found; used null instead.',
    ]);
  });

  describe('test runs (FR-67, ADR 0009)', () => {
    const data = { reservationId: 'AA-1', amount: 90 };
    const run = async (
      cfg: Partial<HttpConfig>,
      options: { test?: boolean; real?: boolean },
      connection: ResolvedConnection | null = PAYMENTS,
    ) => {
      const { transport, requests } = fakeTransport({ status: 201 });
      const outcome = await createHttpHandler({
        connections: fakeConnections(connection).resolver,
        transport,
      }).run(refund(cfg), stepContext({ data, ...options }), stepDeps());
      return { outcome, requests };
    };

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
      'records a %s instead of sending it, with credentials left out',
      async (method) => {
        const { outcome, requests } = await run({ method }, { test: true });
        expect(requests).toHaveLength(0);
        expect(outcome).toMatchObject({
          kind: 'completed',
          output: { dryRun: true, status: 200, headers: {}, body: null, latencyMs: 0 },
          input: {
            method,
            url: 'https://api.payments.example/v1/refunds',
            connection: 'Payments',
            headers: ['Content-Type'],
            body: '{ "reservationId": "AA-1", "amount": 90 }',
          },
        });
        expect(outcome.logs?.at(-1)?.msg).toBe(HTTP_COPY.dryRun(method, 'api.payments.example'));
        expect(JSON.stringify(outcome)).not.toContain('sk_live_secret');
      },
    );

    it('answers with the sample response, as JSON when it is JSON', async () => {
      const json = await run({ sampleResponse: '{ "refundId": "re_1" }' }, { test: true });
      expect(json.outcome).toMatchObject({ output: { body: { refundId: 're_1' } } });
      const text = await run({ sampleResponse: 'Accepted' }, { test: true });
      expect(text.outcome).toMatchObject({ output: { body: 'Accepted' } });
    });

    it('sends reads, and sends everything when the run is for real or not a test', async () => {
      expect((await run({ method: 'GET' }, { test: true })).requests).toHaveLength(1);
      const real = await run({ sampleResponse: '{}' }, { test: true, real: true });
      expect(real.requests).toHaveLength(1);
      expect(real.outcome).toMatchObject({ output: { status: 201 } });
      expect((await run({}, {})).requests).toHaveLength(1);
    });

    it('still fails a request that could not be sent', async () => {
      const gone = await run({}, { test: true }, null);
      expect(gone.outcome).toMatchObject({ kind: 'failed', error: HTTP_COPY.noConnection });
    });
  });
});
