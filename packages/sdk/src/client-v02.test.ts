// SDK 0.2 (D-342): lists with all(), events and approvals, contracts, agents, flows and push,
// the live stream and runs.wait().

import { describe, expect, it, vi } from 'vitest';
import { WeirClient } from './client';
import { WeirApiError } from './errors';
import { event, flow } from './flow';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' },
  });

/** A text/event-stream body that sends `chunks` and then stays open until it is cancelled. */
function sse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

type Route = (url: URL, init: RequestInit) => Response | Promise<Response>;

function client(route: Route) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) =>
    route(new URL(String(input)), init ?? {}),
  );
  const c = new WeirClient({
    apiKey: 'cdt_test',
    baseUrl: 'https://api.weir.morganwest.me',
    fetch,
    sleep: async () => {},
  });
  return { c, fetch };
}

const FLOW = {
  id: 'flw_1',
  name: 'Ping',
  description: '',
  status: 'active',
  currentVersion: 2,
  trigger: { kind: 'event', name: 'demo.ping' },
  hasUnpublishedChanges: true,
  updatedAt: '2026-12-13T10:00:00.000Z',
  publishedAt: '2026-12-12T10:00:00.000Z',
  draft: {},
  draftRevision: 5,
  draftHash: 'a',
  definitionHash: 'b',
  createdAt: '2026-12-01T10:00:00.000Z',
};

const ping = flow({ name: 'Ping', trigger: event('demo.ping') }, ({ step }) => {
  step.emit('Pong', { event: 'demo.pong' });
});

describe('lists and pagination', () => {
  it('pages through events, approvals and the ledger with all()', async () => {
    const pages: Record<string, unknown[]> = {
      '/v1/events': [
        { items: [{ id: 'evt_1' }], nextCursor: 'c1' },
        { items: [{ id: 'evt_2' }], nextCursor: null },
      ],
      '/v1/approvals': [{ items: [{ id: 'apr_1' }], nextCursor: null }],
      '/v1/ledger': [{ items: [{ seq: 4 }], nextCursor: null }],
    };
    const { c, fetch } = client((url) => json(200, pages[url.pathname]?.shift()));
    const events = [];
    for await (const e of c.events.all({ status: 'blocked' })) events.push(e.id);
    expect(events).toEqual(['evt_1', 'evt_2']);
    expect(String(fetch.mock.calls[1]?.[0])).toBe(
      'https://api.weir.morganwest.me/v1/events?status=blocked&cursor=c1',
    );
    for await (const a of c.approvals.all({ status: 'pending' })) expect(a.id).toBe('apr_1');
    for await (const l of c.ledger.all({ after: 'seq3' })) expect(l.seq).toBe(4);
    expect(String(fetch.mock.calls.at(-1)?.[0])).toContain('/v1/ledger?cursor=seq3');
  });

  it('gets one approval and lists contracts and agents', async () => {
    const { c, fetch } = client((url) => json(200, { path: url.pathname, items: [] }));
    await c.approvals.get('apr_1');
    await c.contracts.list();
    await c.agents.list();
    expect(fetch.mock.calls.map(([u]) => new URL(String(u)).pathname)).toEqual([
      '/v1/approvals/apr_1',
      '/v1/contracts',
      '/v1/agents',
    ]);
  });
});

describe('flows', () => {
  it('reads flows and versions, validates, saves and publishes', async () => {
    const { c, fetch } = client((url, init) =>
      json(200, { path: url.pathname, method: init.method, body: init.body ?? null }),
    );
    await c.flows.list({ status: 'active' });
    await c.flows.get('flw_1');
    await c.flows.versions('flw_1');
    await c.flows.version('flw_1', 3);
    await c.flows.validate({ nodes: [] }, { flowId: 'flw_1' });
    await c.flows.saveDraft('flw_1', { expectedRevision: 5, draft: { nodes: [] } });
    await c.flows.publish('flw_1', { expectedRevision: 6, note: 'From CI' });
    const calls = fetch.mock.calls.map(
      ([u, init]) => `${init?.method} ${new URL(String(u)).pathname}`,
    );
    expect(calls).toEqual([
      'GET /v1/flows',
      'GET /v1/flows/flw_1',
      'GET /v1/flows/flw_1/versions',
      'GET /v1/flows/flw_1/versions/3',
      'POST /v1/flows/validate',
      'PUT /v1/flows/flw_1/draft',
      'POST /v1/flows/flw_1/publish',
    ]);
    expect(JSON.parse(String(fetch.mock.calls[4]?.[1]?.body))).toEqual({
      draft: { nodes: [] },
      flowId: 'flw_1',
    });
  });

  it('push creates a flow it cannot find by name', async () => {
    const { c, fetch } = client((_url, init) => {
      if (init.method === 'GET') return json(200, { items: [{ ...FLOW, name: 'Other' }] });
      return json(201, { ...FLOW, hasUnpublishedChanges: true });
    });
    const pushed = await c.flows.push(ping);
    expect(pushed).toMatchObject({ created: true, published: null });
    const body = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
    expect(body.name).toBe('Ping');
    expect(body.draft).toEqual(ping.toDefinition());
  });

  it('push saves over the flow with the same name at its revision, then publishes', async () => {
    const seen: string[] = [];
    const { c, fetch } = client((url, init) => {
      seen.push(`${init.method} ${url.pathname}`);
      if (url.pathname === '/v1/flows') return json(200, { items: [FLOW] });
      if (init.method === 'GET') return json(200, FLOW);
      if (init.method === 'PUT') return json(200, { ...FLOW, draftRevision: 6 });
      return json(200, { flow: FLOW, version: { version: 3, live: true } });
    });
    const pushed = await c.flows.push(ping, { publish: { note: 'From CI' } });
    expect(seen).toEqual([
      'GET /v1/flows',
      'GET /v1/flows/flw_1',
      'PUT /v1/flows/flw_1/draft',
      'POST /v1/flows/flw_1/publish',
    ]);
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).expectedRevision).toBe(5);
    expect(JSON.parse(String(fetch.mock.calls[3]?.[1]?.body))).toEqual({
      expectedRevision: 6,
      note: 'From CI',
    });
    expect(pushed).toMatchObject({ created: false, published: { version: 3 } });
  });

  it('push does not save a draft that has not changed', async () => {
    const coded = flow({ id: 'flw_1', name: 'Ping', trigger: event('demo.ping') }, () => {});
    const { c, fetch } = client(() =>
      json(200, { ...FLOW, draft: coded.toDefinition(), hasUnpublishedChanges: false }),
    );
    const pushed = await c.flows.push(coded, { publish: { note: 'From CI' } });
    expect(pushed).toMatchObject({ created: false, published: null });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
  });

  it('push does not publish a draft that is already live', async () => {
    const { c, fetch } = client((_url, init) => {
      if (init.method === 'PUT') return json(200, { ...FLOW, hasUnpublishedChanges: false });
      return json(200, FLOW);
    });
    const coded = flow({ id: 'flw_1', name: 'Ping', trigger: event('demo.ping') }, () => {});
    const pushed = await c.flows.push(coded, { publish: { note: 'From CI' } });
    expect(pushed.published).toBeNull();
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PUT']);
  });
});

describe('stream', () => {
  it('sends the key and topics, yields messages and resumes with Last-Event-ID', async () => {
    const entry = (seq: number) =>
      `id: ${seq}\nevent: runs\ndata: ${JSON.stringify({ seq, type: 'run.completed', subject: { kind: 'run', id: 'run_1' }, correlationId: null, ts: 't' })}\n\n`;
    let opened = 0;
    const { c, fetch } = client(() => {
      opened += 1;
      if (opened === 1) {
        // Ends after one entry: the client reconnects.
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                `event: ready\ndata: {"workspaceId":"ws_1","topics":["runs"],"head":0,"resumed":false}\n\n${entry(1)}`,
              ),
            );
            controller.close();
          },
        });
        return new Response(body, { status: 200 });
      }
      return sse([entry(2)]);
    });
    const kinds: string[] = [];
    for await (const message of c.stream({ topics: ['runs'] })) {
      kinds.push(message.kind === 'entry' ? `entry ${message.id}` : message.kind);
      if (kinds.length === 3) break;
    }
    expect(kinds).toEqual(['ready', 'entry 1', 'entry 2']);
    const [firstUrl, firstInit] = fetch.mock.calls[0] ?? [];
    expect(String(firstUrl)).toBe('https://api.weir.morganwest.me/v1/stream?topics=runs');
    const headersOf = (init: RequestInit | undefined) =>
      (init?.headers ?? {}) as Record<string, string>;
    expect(headersOf(firstInit).authorization).toBe('Bearer cdt_test');
    expect(headersOf(fetch.mock.calls[1]?.[1])['last-event-id']).toBe('1');
  });

  it('throws a WeirApiError the client cannot fix, such as a missing scope', async () => {
    const { c } = client(() =>
      json(403, { type: 'about:blank', title: 'Forbidden', status: 403, code: 'forbidden' }),
    );
    await expect(c.stream().next()).rejects.toBeInstanceOf(WeirApiError);
  });
});

describe('runs.wait', () => {
  it('re-reads the run when the stream says it changed, and returns it once final', async () => {
    const statuses = ['running', 'completed'];
    const { c } = client((url) => {
      if (url.pathname === '/v1/stream') {
        return sse([
          `id: 9\nevent: runs\ndata: ${JSON.stringify({ seq: 9, type: 'run.completed', subject: { kind: 'run', id: 'run_1' }, correlationId: null, ts: 't' })}\n\n`,
        ]);
      }
      return json(200, { id: 'run_1', status: statuses.shift(), steps: [] });
    });
    const run = await c.runs.wait('run_1', { pollIntervalMs: 60_000 });
    expect(run.status).toBe('completed');
  });

  it('polls when there is no stream, and honours until', async () => {
    const statuses = ['queued', 'running', 'waiting'];
    const { c } = client((url) => {
      if (url.pathname === '/v1/stream') {
        return json(403, { type: 'about:blank', title: 'Forbidden', status: 403 });
      }
      return json(200, { id: 'run_1', status: statuses.shift(), steps: [] });
    });
    const run = await c.runs.wait('run_1', {
      pollIntervalMs: 1,
      until: (r) => r.status === 'waiting',
    });
    expect(run.status).toBe('waiting');
  });

  it('gives up after timeoutMs', async () => {
    const { c } = client((url) =>
      url.pathname === '/v1/stream'
        ? sse([])
        : json(200, { id: 'run_1', status: 'running', steps: [] }),
    );
    await expect(c.runs.wait('run_1', { timeoutMs: 20, pollIntervalMs: 60_000 })).rejects.toThrow(
      'Run run_1 did not finish in time.',
    );
  });
});
