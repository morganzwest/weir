import type { LiveMessage, LiveTopic, LiveTouch } from '@weir/schemas';
import { afterEach, describe, expect, it } from 'vitest';
import { LiveConnection, type LiveStatus, reconnectDelay } from './live-connection';

const encoder = new TextEncoder();

/** A fake /v1/stream: each fetch gets the next scripted response; streams stay open until ended. */
class FakeServer {
  calls: { url: string; headers: Record<string, string> }[] = [];
  streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  responses: (() => Response)[] = [];

  fetch: typeof fetch = async (input, init) => {
    this.calls.push({
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const next = this.responses.shift();
    if (next) return next();
    const signal = init?.signal;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.streams.push(controller);
        signal?.addEventListener('abort', () => {
          try {
            controller.error(new Error('aborted'));
          } catch {
            // already closed
          }
        });
      },
    });
    return new Response(body, { status: 200 });
  };

  send(text: string, index = this.streams.length - 1): void {
    this.streams[index]?.enqueue(encoder.encode(text));
  }

  end(index = this.streams.length - 1): void {
    this.streams[index]?.close();
  }
}

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const ready = (head: number, id = head) =>
  `retry: 3000\n\nid: ${id}\nevent: ready\ndata: ${JSON.stringify({
    workspaceId: 'ws_1',
    topics: ['events'],
    head,
    resumed: false,
  })}\n\n`;

const message = (seq: number, topic = 'events') =>
  `id: ${seq}\nevent: ${topic}\ndata: ${JSON.stringify({
    seq,
    type: 'event.received',
    subject: { kind: 'event', id: `evt_${seq}` },
    correlationId: null,
    ts: '2026-12-05T10:00:00.000Z',
  })}\n\n`;

const connections: LiveConnection[] = [];
afterEach(() => {
  for (const connection of connections.splice(0)) connection.stop();
});

function connect(
  server: FakeServer,
  overrides: {
    stallMs?: number;
    onTouch?: (touch: LiveTouch) => void;
    onSignedOut?: () => void;
  } = {},
) {
  const statuses: LiveStatus[] = [];
  const messages: [LiveTopic, LiveMessage][] = [];
  let resets = 0;
  const connection = new LiveConnection({
    workspaceId: 'ws_1',
    topics: ['events', 'runs'],
    fetch: server.fetch,
    random: () => 0,
    backoff: { baseMs: 10, maxMs: 40 },
    onStatus: (status) => statuses.push(status),
    onReady: () => undefined,
    onMessage: (topic, msg) => messages.push([topic, msg]),
    onReset: () => {
      resets += 1;
    },
    ...overrides,
  });
  connections.push(connection);
  connection.start();
  return { connection, statuses, messages, resets: () => resets };
}

describe('reconnectDelay', () => {
  it('grows exponentially to the cap with full jitter', () => {
    const top = () => 0.999_999;
    expect(reconnectDelay(0, { baseMs: 1_000, maxMs: 30_000 }, top)).toBe(999);
    expect(reconnectDelay(2, { baseMs: 1_000, maxMs: 30_000 }, top)).toBe(3_999);
    expect(reconnectDelay(9, { baseMs: 1_000, maxMs: 30_000 }, top)).toBe(29_999);
    expect(reconnectDelay(9, { baseMs: 1_000, maxMs: 30_000 }, () => 0)).toBe(0);
  });
});

describe('LiveConnection', () => {
  it('opens the same-origin stream for the workspace and goes live on ready', async () => {
    const server = new FakeServer();
    const { connection, statuses, messages } = connect(server);
    await until(() => server.streams.length === 1);
    expect(server.calls[0]?.url).toBe('/v1/stream?ws=ws_1&topics=events%2Cruns');
    expect(connection.status).toBe('connecting');

    server.send(ready(4));
    await until(() => connection.status === 'live');
    server.send(message(5));
    await until(() => messages.length === 1);
    expect(messages[0]?.[0]).toBe('events');
    expect(messages[0]?.[1].subject.id).toBe('evt_5');
    expect(connection.lastEventId).toBe('5');
    expect(statuses).toEqual(['live']);
  });

  it('reconnects with Last-Event-ID after the stream ends', async () => {
    const server = new FakeServer();
    const { connection, statuses } = connect(server);
    await until(() => server.streams.length === 1);
    server.send(ready(1) + message(2));
    await until(() => connection.lastEventId === '2');
    server.end();
    await until(() => server.streams.length === 2);
    expect(statuses).toContain('reconnecting');
    expect(server.calls[1]?.headers['last-event-id']).toBe('2');
    server.send(ready(2));
    await until(() => connection.status === 'live');
  });

  it('backs off after refusals and keeps trying', async () => {
    const server = new FakeServer();
    server.responses.push(
      () => new Response('{}', { status: 503 }),
      () => new Response('{}', { status: 403 }),
    );
    const { connection } = connect(server);
    await until(() => server.streams.length === 1);
    expect(server.calls).toHaveLength(3);
    expect(connection.status).toBe('reconnecting');
    server.send(ready(0));
    await until(() => connection.status === 'live');
  });

  it('stops for good and reports a signed-out session on 401 (D-189)', async () => {
    const server = new FakeServer();
    server.responses.push(() => new Response('{}', { status: 401 }));
    let signedOut = 0;
    const { connection } = connect(server, {
      onSignedOut: () => {
        signedOut += 1;
      },
    });
    await until(() => signedOut === 1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(server.calls).toHaveLength(1);
    expect(server.streams).toHaveLength(0);
    connection.retryNow();
    expect(server.calls).toHaveLength(1);
  });

  it('treats a silent stream as dead and reconnects', async () => {
    const server = new FakeServer();
    const { connection } = connect(server, { stallMs: 50 });
    await until(() => server.streams.length === 1);
    server.send(ready(0));
    await until(() => connection.status === 'live');
    await until(() => server.streams.length === 2, 1_000);
  });

  it('passes resets on and ignores malformed frames and unknown events', async () => {
    const server = new FakeServer();
    const { messages, resets } = connect(server);
    await until(() => server.streams.length === 1);
    server.send(`${ready(0)}event: events\ndata: not json\n\nevent: agents\ndata: {}\n\n`);
    server.send('event: reset\ndata: {"head":9}\n\n');
    await until(() => resets() === 1);
    expect(messages).toEqual([]);
  });

  it('passes run touches on without moving the last event ID (D-105)', async () => {
    const server = new FakeServer();
    const touches: LiveTouch[] = [];
    const { connection } = connect(server, { onTouch: (touch) => touches.push(touch) });
    await until(() => server.streams.length === 1);
    const touch = { topic: 'runs', subject: { kind: 'run', id: 'run_1' } };
    server.send(`${ready(4)}event: touch\ndata: ${JSON.stringify(touch)}\n\n`);
    server.send('event: touch\ndata: {"topic":"nope"}\n\n');
    await until(() => touches.length === 1);
    expect(touches).toEqual([touch]);
    expect(connection.lastEventId).toBe('4');
  });

  it('stops for good', async () => {
    const server = new FakeServer();
    const { connection } = connect(server);
    await until(() => server.streams.length === 1);
    connection.stop();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(server.calls).toHaveLength(1);
  });
});

describe('LiveConnection.drop', () => {
  it('ends the current stream and reconnects with the last event ID', async () => {
    const server = new FakeServer();
    const { connection } = connect(server);
    await until(() => server.streams.length === 1);
    server.send(ready(3));
    await until(() => connection.status === 'live');
    connection.drop();
    await until(() => connection.status === 'reconnecting');
    await until(() => server.streams.length === 2);
    expect(server.calls[1]?.headers['last-event-id']).toBe('3');
  });
});
