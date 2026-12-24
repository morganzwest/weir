// Hub behaviour with an in-memory ledger and a fake LISTEN connection (BUILD_PLAN §3.5, D-90).
// The Postgres-backed fan-out and tenant filtering are proven in stream.int.test.ts.

import { type LiveMessage, replyWake } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { type HubListener, type HubListenerEvents, LiveHub, type StreamSink } from './hub';

const logger = createLogger({ serviceName: 'hub-test', level: 'fatal' }) as FastifyBaseLogger;

async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Parsed {
  id?: string;
  event?: string;
  data?: unknown;
  comment?: boolean;
}

/** Collects frames written to a stream and parses them back. */
class MemorySink implements StreamSink {
  chunks: string[] = [];
  closed = false;
  accept = true;
  write(chunk: string): boolean {
    if (this.closed) return false;
    this.chunks.push(chunk);
    return this.accept;
  }
  close(): void {
    this.closed = true;
  }
  get frames(): Parsed[] {
    return this.chunks
      .join('')
      .split('\n\n')
      .filter((block) => block.length > 0)
      .map((block) => {
        const frame: Parsed = {};
        for (const line of block.split('\n')) {
          if (line.startsWith(':')) frame.comment = true;
          else if (line.startsWith('id: ')) frame.id = line.slice(4);
          else if (line.startsWith('event: ')) frame.event = line.slice(7);
          else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
        }
        return frame;
      });
  }
  events(name?: string): Parsed[] {
    return this.frames.filter((f) => f.event !== undefined && (!name || f.event === name));
  }
}

class FakeListener implements HubListener {
  channels = new Set<string>();
  connected = true;
  closed = false;
  constructor(readonly events: HubListenerEvents) {}
  async listen(channel: string) {
    this.channels.add(channel);
  }
  async unlisten(channel: string) {
    this.channels.delete(channel);
  }
  async close() {
    this.closed = true;
  }
  notify(workspaceId: string, payload = '{}') {
    if (this.channels.has(`ws:${workspaceId}`))
      this.events.onNotification(`ws:${workspaceId}`, payload);
  }
}

/** One ledger per workspace, as liveHead/liveChangesAfter would read it. */
class MemoryLedger {
  rows = new Map<string, LiveMessage[]>();
  reads = 0;
  failNext = 0;
  append(workspaceId: string, type = 'event.received'): LiveMessage {
    const list = this.rows.get(workspaceId) ?? [];
    const row: LiveMessage = {
      seq: list.length + 1,
      type,
      subject: { kind: type.split('.')[0] ?? 'x', id: `id_${list.length + 1}` },
      correlationId: null,
      ts: new Date(0).toISOString(),
    };
    list.push(row);
    this.rows.set(workspaceId, list);
    return row;
  }
  head = async (_org: string, ws: string) => this.rows.get(ws)?.length ?? 0;
  changesAfter = async (_org: string, ws: string, after: number, limit: number) => {
    this.reads += 1;
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('database unavailable');
    }
    return (this.rows.get(ws) ?? []).filter((r) => r.seq > after).slice(0, limit);
  };
}

function setup(options: ConstructorParameters<typeof LiveHub>[1] = {}) {
  const ledger = new MemoryLedger();
  let listener: FakeListener | undefined;
  const hub = new LiveHub(
    {
      createListener: (events) => {
        listener = new FakeListener(events);
        return listener;
      },
      head: ledger.head,
      changesAfter: ledger.changesAfter,
      logger,
    },
    { pollMs: 20, errorRetryMs: 10, ...options },
  );
  const open = async (
    workspaceId: string,
    topics: Parameters<LiveHub['open']>[0]['topics'] = ['events', 'runs', 'approvals', 'ledger'],
    lastEventId: number | null = null,
    principalKey = 'usr_1',
    userId: string | null = null,
  ) => {
    const sink = new MemorySink();
    const sub = await hub.open({
      orgId: 'org_1',
      workspaceId,
      topics,
      lastEventId,
      principalKey,
      userId,
      sink,
    });
    return { sink, sub };
  };
  const fake = () => {
    if (!listener) throw new Error('no listener yet');
    return listener;
  };
  return { hub, ledger, open, listener: fake };
}

const hubs: LiveHub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((hub) => hub.close()));
});

function tracked(options?: ConstructorParameters<typeof LiveHub>[1]) {
  const ctx = setup(options);
  hubs.push(ctx.hub);
  return ctx;
}

describe('LiveHub', () => {
  it('starts a fresh stream at the head with retry and ready, and LISTENs on the workspace', async () => {
    const { ledger, open, listener } = tracked();
    ledger.append('ws_a');
    ledger.append('ws_a');
    const { sink } = await open('ws_a', ['events']);
    expect(sink.chunks[0]).toMatch(/^retry: 3000\n\n/);
    expect(sink.events()).toEqual([
      {
        id: '2',
        event: 'ready',
        data: { workspaceId: 'ws_a', topics: ['events'], head: 2, resumed: false },
      },
    ]);
    expect([...listener().channels]).toEqual(['ws:ws_a']);
  });

  it('fans an entry out to every stream of the workspace and to no other workspace', async () => {
    const { ledger, open, listener } = tracked();
    const a1 = await open('ws_a');
    const a2 = await open('ws_a', ['events'], null, 'usr_2');
    const b = await open('ws_b');

    const row = ledger.append('ws_a');
    listener().notify('ws_a');
    await until(
      () => a1.sink.events('events').length === 1 && a2.sink.events('events').length === 1,
    );

    expect(a1.sink.events('events')[0]).toEqual({ id: '1', event: 'events', data: row });
    // Every entry is on the ledger topic too, for streams that asked for it.
    expect(a1.sink.events('ledger')).toEqual([{ id: '1', event: 'ledger', data: row }]);
    expect(a2.sink.events('ledger')).toEqual([]);
    expect(b.sink.events()).toHaveLength(1); // ready only
  });

  it('sends a stream only its topics, and moves its cursor past the rest on the heartbeat', async () => {
    const { ledger, open, listener } = tracked({ heartbeatMs: 30 });
    const { sink } = await open('ws_a', ['runs']);
    ledger.append('ws_a', 'event.received');
    ledger.append('ws_a', 'run.started');
    ledger.append('ws_a', 'key.created');
    listener().notify('ws_a');
    await until(() => sink.events('runs').length === 1);
    expect(sink.events('runs')[0]?.id).toBe('2');
    await until(() => sink.frames.some((f) => f.comment && f.id === '3'));
    expect(sink.events()).toHaveLength(2); // ready and the run
  });

  it('replays entries after Last-Event-ID, then continues live', async () => {
    const { ledger, open, listener } = tracked();
    for (let i = 0; i < 5; i += 1) ledger.append('ws_a');
    const { sink } = await open('ws_a', ['events'], 2);
    await until(() => sink.events('events').length === 3);
    expect(sink.events('ready')[0]?.data).toMatchObject({ head: 2, resumed: true });
    expect(sink.events('events').map((f) => f.id)).toEqual(['3', '4', '5']);

    ledger.append('ws_a');
    listener().notify('ws_a');
    await until(() => sink.events('events').length === 4);
    expect(sink.events('events').at(-1)?.id).toBe('6');
  });

  it('sends reset instead of replaying a cursor too far behind or ahead of the ledger', async () => {
    const { ledger, open } = tracked({ catchUpMax: 3 });
    for (let i = 0; i < 10; i += 1) ledger.append('ws_a');
    const behind = await open('ws_a', ['events'], 2);
    const ahead = await open('ws_a', ['events'], 99);
    for (const { sink } of [behind, ahead]) {
      expect(sink.events().map((f) => [f.event, f.id, f.data])).toEqual([
        ['ready', '10', { workspaceId: 'ws_a', topics: ['events'], head: 10, resumed: false }],
        ['reset', '10', { head: 10 }],
      ]);
    }
  });

  it('reads the ledger in batches until it is drained', async () => {
    const { ledger, open } = tracked({ batchSize: 2 });
    for (let i = 0; i < 5; i += 1) ledger.append('ws_a');
    const { sink } = await open('ws_a', ['events'], 0);
    await until(() => sink.events('events').length === 5);
    expect(sink.events('events').map((f) => f.id)).toEqual(['1', '2', '3', '4', '5']);
  });

  it('coalesces a burst of notifications into a few reads', async () => {
    const { ledger, open, listener } = tracked();
    const { sink } = await open('ws_a', ['events']);
    const before = ledger.reads;
    for (let i = 0; i < 50; i += 1) {
      ledger.append('ws_a');
      listener().notify('ws_a');
    }
    await until(() => sink.events('events').length === 50);
    expect(ledger.reads - before).toBeLessThan(5);
  });

  it('retries a failed read and still delivers', async () => {
    const { ledger, open, listener } = tracked();
    const { sink } = await open('ws_a', ['events']);
    ledger.failNext = 2;
    ledger.append('ws_a');
    listener().notify('ws_a');
    await until(() => sink.events('events').length === 1);
  });

  it('polls while the LISTEN connection is down and catches up when it returns', async () => {
    const { ledger, open, listener } = tracked();
    const { sink } = await open('ws_a', ['events']);
    listener().events.onDisconnected(new Error('gone'));
    ledger.append('ws_a');
    // No notification: the poll finds it.
    await until(() => sink.events('events').length === 1);
    listener().events.onConnected();
    ledger.append('ws_a');
    listener().events.onConnected();
    await until(() => sink.events('events').length === 2);
  });

  it('drops a client that cannot keep up', async () => {
    const { hub, ledger, open, listener } = tracked();
    const { sink } = await open('ws_a', ['events']);
    sink.accept = false;
    ledger.append('ws_a');
    listener().notify('ws_a');
    await until(() => sink.closed);
    expect(hub.size).toBe(0);
  });

  it('counts streams per principal and UNLISTENs when the last stream of a workspace closes', async () => {
    const { hub, open, listener } = tracked();
    const one = await open('ws_a', ['events'], null, 'key_1');
    const two = await open('ws_a', ['events'], null, 'key_1');
    expect(hub.countFor('key_1')).toBe(2);
    expect(hub.size).toBe(2);
    one.sub.close();
    expect(one.sink.closed).toBe(true);
    expect(hub.countFor('key_1')).toBe(1);
    expect(listener().channels.has('ws:ws_a')).toBe(true);
    two.sub.close();
    two.sub.close();
    expect(hub.countFor('key_1')).toBe(0);
    expect(hub.size).toBe(0);
    await until(() => !listener().channels.has('ws:ws_a'));
  });

  it('ends every stream and the LISTEN connection on close, and refuses new streams', async () => {
    const { hub, open, listener } = tracked();
    const a = await open('ws_a');
    const b = await open('ws_b');
    await hub.close();
    expect(a.sink.closed && b.sink.closed).toBe(true);
    expect(listener().closed).toBe(true);
    expect(hub.size).toBe(0);
    await expect(open('ws_a')).rejects.toThrow('shutting down');
  });

  describe('run wake-ups as touch frames (D-105)', () => {
    const RUN_A = 'run_01h455vb4pex5vsknk084sn02q';
    const RUN_B = 'run_01h455vb4pex5vsknk084sn02r';
    const wake = (id: string) => JSON.stringify({ t: 'run', id });

    it('sends runs subscribers one ID-less touch per woken run, coalesced and deduplicated', async () => {
      const { open, listener } = tracked({ touchCoalesceMs: 20 });
      const runs = await open('ws_a', ['runs']);
      const events = await open('ws_a', ['events'], null, 'usr_2');
      const other = await open('ws_b', ['runs'], null, 'usr_3');
      listener().notify('ws_a', wake(RUN_A));
      listener().notify('ws_a', wake(RUN_A));
      listener().notify('ws_a', wake(RUN_B));
      await until(() => runs.sink.events('touch').length === 2);
      expect(runs.sink.events('touch')).toEqual([
        { event: 'touch', data: { topic: 'runs', subject: { kind: 'run', id: RUN_A } } },
        { event: 'touch', data: { topic: 'runs', subject: { kind: 'run', id: RUN_B } } },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(runs.sink.events('touch')).toHaveLength(2);
      expect(events.sink.events('touch')).toEqual([]);
      expect(other.sink.events('touch')).toEqual([]);
    });

    it('sends knowledge progress to knowledge subscribers only (D-121)', async () => {
      const SOURCE = 'ks_01h455vb4pex5vsknk084sn02q';
      const { open, listener } = tracked({ touchCoalesceMs: 20 });
      const knowledge = await open('ws_a', ['knowledge']);
      const runs = await open('ws_a', ['runs'], null, 'usr_2');
      listener().notify('ws_a', JSON.stringify({ t: 'knowledge', id: SOURCE }));
      listener().notify('ws_a', JSON.stringify({ t: 'knowledge', id: SOURCE }));
      listener().notify('ws_a', wake(RUN_A));
      await until(() => knowledge.sink.events('touch').length === 1);
      await until(() => runs.sink.events('touch').length === 1);
      expect(knowledge.sink.events('touch')).toEqual([
        {
          event: 'touch',
          data: { topic: 'knowledge', subject: { kind: 'knowledge', id: SOURCE } },
        },
      ]);
      expect(runs.sink.events('touch')).toEqual([
        { event: 'touch', data: { topic: 'runs', subject: { kind: 'run', id: RUN_A } } },
      ]);
    });

    it('sends replies being written to replies subscribers only, coalesced, IDs only (D-273)', async () => {
      const TURN = 'turn_01h455vb4pex5vsknk084sn02q';
      const { open, listener } = tracked({ touchCoalesceMs: 20 });
      const replies = await open('ws_a', ['replies']);
      const runs = await open('ws_a', ['runs', 'ledger'], null, 'usr_2');
      for (let i = 0; i < 5; i += 1) listener().notify('ws_a', replyWake(TURN));
      await until(() => replies.sink.events('touch').length === 1);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(replies.sink.events('touch')).toEqual([
        { event: 'touch', data: { topic: 'replies', subject: { kind: 'turn', id: TURN } } },
      ]);
      expect(runs.sink.events('touch')).toEqual([]);
    });

    it('ignores event notifications and malformed payloads', async () => {
      const { open, listener } = tracked({ touchCoalesceMs: 5 });
      const runs = await open('ws_a', ['runs']);
      listener().notify(
        'ws_a',
        JSON.stringify({ t: 'event', id: 'evt_01h455vb4pex5vsknk084sn02q' }),
      );
      listener().notify('ws_a', '{"t":"run","id":"run_x"}');
      listener().notify('ws_a', 'garbage');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(runs.sink.events('touch')).toEqual([]);
    });

    it('sends one touch without a subject when too many runs woke at once', async () => {
      const { open, listener } = tracked({ touchCoalesceMs: 20 });
      const runs = await open('ws_a', ['runs']);
      for (let i = 0; i < 101; i += 1) {
        listener().notify('ws_a', wake(`run_01h455vb4pex5vsknk084s${String(i).padStart(4, '0')}`));
      }
      await until(() => runs.sink.events('touch').length > 0);
      expect(runs.sink.events('touch')).toEqual([
        { event: 'touch', data: { topic: 'runs', subject: null } },
      ]);
    });

    it('counts the subject limit per topic, so a burst of runs keeps knowledge touches precise', async () => {
      const SOURCE = 'ks_01h455vb4pex5vsknk084sn02q';
      const { open, listener } = tracked({ touchCoalesceMs: 20 });
      const runs = await open('ws_a', ['runs']);
      const knowledge = await open('ws_a', ['knowledge'], null, 'usr_2');
      for (let i = 0; i < 101; i += 1) {
        listener().notify('ws_a', wake(`run_01h455vb4pex5vsknk084s${String(i).padStart(4, '0')}`));
      }
      listener().notify('ws_a', JSON.stringify({ t: 'knowledge', id: SOURCE }));
      await until(() => knowledge.sink.events('touch').length > 0);
      await until(() => runs.sink.events('touch').length > 0);
      expect(knowledge.sink.events('touch')).toEqual([
        {
          event: 'touch',
          data: { topic: 'knowledge', subject: { kind: 'knowledge', id: SOURCE } },
        },
      ]);
      expect(runs.sink.events('touch')).toEqual([
        { event: 'touch', data: { topic: 'runs', subject: null } },
      ]);
    });
  });
  describe('notification wake-ups (D-133)', () => {
    const OWNER = 'usr_01h455vb4pex5vsknk084sn02q';
    const ADMIN = 'usr_01h455vb4pex5vsknk084sn02r';
    const wake = (u: string) => JSON.stringify({ t: 'notification', u });
    const bell = { event: 'touch', data: { topic: 'notifications', subject: null } };

    it('touches only the woken member’s notifications streams, once per flush', async () => {
      const { open, listener } = tracked({ touchCoalesceMs: 20 });
      const owner = await open('ws_a', ['notifications', 'runs'], null, OWNER, OWNER);
      const ownerTab = await open('ws_a', ['notifications'], null, OWNER, OWNER);
      const ownerRunsOnly = await open('ws_a', ['runs'], null, OWNER, OWNER);
      const admin = await open('ws_a', ['notifications'], null, ADMIN, ADMIN);
      const key = await open('ws_a', ['runs'], null, 'key_1', null);
      const elsewhere = await open('ws_b', ['notifications'], null, OWNER, OWNER);
      listener().notify('ws_a', wake(OWNER));
      listener().notify('ws_a', wake(OWNER));
      await until(() => owner.sink.events('touch').length === 1);
      await until(() => ownerTab.sink.events('touch').length === 1);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(owner.sink.events('touch')).toEqual([bell]);
      expect(ownerTab.sink.events('touch')).toEqual([bell]);
      for (const other of [ownerRunsOnly, admin, key, elsewhere])
        expect(other.sink.events('touch')).toEqual([]);
    });

    it('ignores wake-ups without a valid member ID', async () => {
      const { open, listener } = tracked({ touchCoalesceMs: 5 });
      const owner = await open('ws_a', ['notifications'], null, OWNER, OWNER);
      listener().notify('ws_a', JSON.stringify({ t: 'notification', u: 'someone' }));
      listener().notify('ws_a', JSON.stringify({ t: 'notification' }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(owner.sink.events('touch')).toEqual([]);
    });
  });
});
