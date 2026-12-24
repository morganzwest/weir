// SSE hub (BUILD_PLAN §3.5, SPEC FR-26, NFR-03, risk R6, D-90).
//
// One dedicated LISTEN connection per api process holds `ws:<id>` for every workspace that has at
// least one open stream. A notification is only a wake-up: the hub then reads that workspace's
// ledger after the lowest cursor of its streams (one query per workspace, however many streams)
// and fans each entry out to the streams whose topics it matches. Because the ledger `seq` is
// gapless and assigned in commit order, the same read serves live delivery, catch-up after a
// reconnect (`Last-Event-ID`) and recovery from notifications missed while the LISTEN connection
// was down. Messages carry IDs only; clients fetch details through permission-checked queries.
//
// Run wake-ups (D-105): the engine and the run actions notify `{ t: 'run', id }` also when nothing
// is written to the ledger (a step starts, a run parks or sleeps). The hub forwards those to the
// workspace's `runs` subscribers as `touch` frames without an `id`, so they never move a client's
// resume cursor; a missed touch is covered by the next ledger message or a reconnect. Knowledge
// sources notify `{ t: 'knowledge', id }` as indexing progresses (D-121); those reach
// `knowledge` subscribers the same way. A member's notifications notify
// `{ t: 'notification', u: userId }` (D-133); those reach only that member's console streams on
// `notifications`, as a subject-less `touch`. A turn writing a reply live notifies
// `{ t: 'reply', id: turnId }` at most every 150 ms (D-273); those reach `replies` subscribers as
// touches of the turn, coalesced like the others, and the console fetches the text.
//
// Tenant filtering: a stream is registered under exactly one workspace, after the route has
// authorised it, and the hub reads that workspace's ledger inside withTenant() for the stream's
// organisation, so RLS backs the routing.

import {
  LIVE_CATCH_UP_MAX,
  LIVE_HEARTBEAT_MS,
  type LiveMessage,
  type LiveTopic,
  type LiveTouch,
  notificationWakeOf,
  topicsForLedgerType,
  touchForNotification,
} from '@weir/schemas';
import type { FastifyBaseLogger } from 'fastify';
import { sseFrame, sseHeartbeat, sseRetry } from './frames';

/** Where a stream's frames go. `write` returns false when the client cannot keep up. */
export interface StreamSink {
  write: (chunk: string) => boolean;
  close: () => void;
}

/** The LISTEN connection, as the hub uses it (core createNotificationListener). */
export interface HubListener {
  listen: (channel: string) => Promise<void>;
  unlisten: (channel: string) => Promise<void>;
  readonly connected: boolean;
  close: () => Promise<void>;
}

export interface HubListenerEvents {
  onNotification: (channel: string, payload: string) => void;
  onConnected: () => void;
  onDisconnected: (error: Error) => void;
}

export interface HubDeps {
  createListener: (events: HubListenerEvents) => HubListener;
  /** Latest ledger seq of the workspace (core liveHead). */
  head: (orgId: string, workspaceId: string) => Promise<number>;
  /** Ledger entries after `afterSeq`, oldest first (core liveChangesAfter). */
  changesAfter: (
    orgId: string,
    workspaceId: string,
    afterSeq: number,
    limit: number,
  ) => Promise<LiveMessage[]>;
  logger: FastifyBaseLogger;
}

export interface HubOptions {
  heartbeatMs?: number;
  /** While the LISTEN connection is down, every workspace is polled this often. */
  pollMs?: number;
  /** Entries read per query. */
  batchSize?: number;
  /** A resume further behind than this gets a `reset`. */
  catchUpMax?: number;
  /** `retry:` hint sent to EventSource clients. */
  retryMs?: number;
  /** Delay before retrying a failed read. */
  errorRetryMs?: number;
  /** Run wake-ups (D-105) are collected this long per workspace, then sent as `touch` frames. */
  touchCoalesceMs?: number;
}

/**
 * Distinct subjects per topic per `touch` flush; more become one "refetch everything" touch for
 * that topic only.
 */
const TOUCH_MAX_SUBJECTS = 100;

export interface OpenStream {
  orgId: string;
  workspaceId: string;
  topics: readonly LiveTopic[];
  /** Parsed `Last-Event-ID`, or null for a fresh stream. */
  lastEventId: number | null;
  /** Counts streams per user or key for the route's limit. */
  principalKey: string;
  /** The signed-in member of a console stream, whose notification wake-ups it gets (D-133). */
  userId?: string | null;
  sink: StreamSink;
}

export interface Subscription {
  readonly workspaceId: string;
  close: () => void;
}

interface Subscriber {
  id: number;
  orgId: string;
  workspaceId: string;
  topics: ReadonlySet<LiveTopic>;
  principalKey: string;
  userId: string | null;
  sink: StreamSink;
  /** Last ledger seq this stream has been given or skipped past. */
  cursor: number;
  /** Last `id` actually written to the client. */
  sentId: number;
  closed: boolean;
}

interface WorkspaceState {
  orgId: string;
  subscribers: Set<Subscriber>;
  /** open() calls in flight for this workspace (registered once they have written `ready`). */
  pending: number;
  pumping: boolean;
  again: boolean;
  retryTimer: NodeJS.Timeout | null;
  /** Subjects woken since the last `touch` flush, by topic then subject ID (D-105, D-121). */
  touched: Map<LiveTopic, Map<string, LiveTouch>>;
  /** Topics with more than TOUCH_MAX_SUBJECTS woken: one touch without a subject each. */
  touchedMany: Set<LiveTopic>;
  /** Members whose notifications changed since the last flush (D-133). */
  wokenUsers: Set<string>;
  touchTimer: NodeJS.Timeout | null;
}

const channelFor = (workspaceId: string) => `ws:${workspaceId}`;
const CHANNEL_PREFIX = 'ws:';

class HubClosedError extends Error {
  constructor() {
    super('The live hub is shutting down.');
    this.name = 'HubClosedError';
  }
}

export class LiveHub {
  readonly #deps: HubDeps;
  readonly #heartbeatMs: number;
  readonly #pollMs: number;
  readonly #batchSize: number;
  readonly #catchUpMax: number;
  readonly #retryMs: number;
  readonly #errorRetryMs: number;
  readonly #touchCoalesceMs: number;
  readonly #workspaces = new Map<string, WorkspaceState>();
  readonly #perPrincipal = new Map<string, number>();
  #listener: HubListener | null = null;
  #heartbeat: NodeJS.Timeout | null = null;
  #poll: NodeJS.Timeout | null = null;
  #nextId = 1;
  #size = 0;
  #closed = false;

  constructor(deps: HubDeps, options: HubOptions = {}) {
    this.#deps = deps;
    this.#heartbeatMs = options.heartbeatMs ?? LIVE_HEARTBEAT_MS;
    this.#pollMs = options.pollMs ?? 2_000;
    this.#batchSize = options.batchSize ?? 500;
    this.#catchUpMax = options.catchUpMax ?? LIVE_CATCH_UP_MAX;
    this.#retryMs = options.retryMs ?? 3_000;
    this.#errorRetryMs = options.errorRetryMs ?? 1_000;
    this.#touchCoalesceMs = options.touchCoalesceMs ?? 250;
  }

  /** Open streams on this process. */
  get size(): number {
    return this.#size;
  }

  /** Open streams of one user or key. */
  countFor(principalKey: string): number {
    return this.#perPrincipal.get(principalKey) ?? 0;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #listenerOrCreate(): HubListener {
    if (!this.#listener) {
      this.#listener = this.#deps.createListener({
        onNotification: (channel, payload) => {
          if (!channel.startsWith(CHANNEL_PREFIX)) return;
          const workspaceId = channel.slice(CHANNEL_PREFIX.length);
          this.#pump(workspaceId);
          this.#touch(workspaceId, payload);
        },
        onConnected: () => {
          this.#stopPolling();
          // Anything committed while the connection was down is caught up from the ledger.
          for (const workspaceId of this.#workspaces.keys()) this.#pump(workspaceId);
        },
        onDisconnected: (error) => {
          this.#deps.logger.warn({ err: error }, 'live hub lost its LISTEN connection');
          this.#startPolling();
        },
      });
    }
    return this.#listener;
  }

  #startPolling(): void {
    if (this.#poll || this.#closed) return;
    this.#poll = setInterval(() => {
      for (const workspaceId of this.#workspaces.keys()) this.#pump(workspaceId);
    }, this.#pollMs);
    this.#poll.unref();
  }

  #stopPolling(): void {
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = null;
  }

  #startHeartbeat(): void {
    if (this.#heartbeat) return;
    this.#heartbeat = setInterval(() => this.#beat(), this.#heartbeatMs);
    this.#heartbeat.unref();
  }

  #beat(): void {
    for (const state of this.#workspaces.values()) {
      for (const sub of state.subscribers) {
        const moved = sub.cursor > sub.sentId;
        this.#write(sub, sseHeartbeat(moved ? sub.cursor : undefined));
        if (moved) sub.sentId = sub.cursor;
      }
    }
  }

  /**
   * Registers an authorised stream: writes `retry` and `ready` (and `reset` when the client's
   * cursor cannot be replayed), then replays entries after `lastEventId` and delivers new ones.
   */
  async open(stream: OpenStream): Promise<Subscription> {
    if (this.#closed) throw new HubClosedError();
    const { workspaceId, orgId } = stream;
    let state = this.#workspaces.get(workspaceId);
    if (!state) {
      state = {
        orgId,
        subscribers: new Set(),
        pending: 0,
        pumping: false,
        again: false,
        retryTimer: null,
        touched: new Map(),
        touchedMany: new Set(),
        wokenUsers: new Set(),
        touchTimer: null,
      };
      this.#workspaces.set(workspaceId, state);
    }
    // Reserve the slot before awaiting, so concurrent opens see the right counts.
    const sub: Subscriber = {
      id: this.#nextId++,
      orgId,
      workspaceId,
      topics: new Set(stream.topics),
      principalKey: stream.principalKey,
      userId: stream.userId ?? null,
      sink: stream.sink,
      cursor: 0,
      sentId: 0,
      closed: false,
    };
    this.#size += 1;
    this.#perPrincipal.set(sub.principalKey, this.countFor(sub.principalKey) + 1);
    const opening = state;
    opening.pending += 1;

    try {
      // LISTEN first, then read the head: anything committed after the head read notifies.
      await this.#listenerOrCreate().listen(channelFor(workspaceId));
      const head = await this.#deps.head(orgId, workspaceId);
      if (this.#closed) throw new HubClosedError();

      const last = stream.lastEventId;
      const replayable = last !== null && last <= head && head - last <= this.#catchUpMax;
      sub.cursor = replayable ? last : head;
      sub.sentId = sub.cursor;
      let preamble = sseRetry(this.#retryMs);
      preamble += sseFrame({
        id: sub.cursor,
        event: 'ready',
        data: { workspaceId, topics: [...sub.topics], head: sub.cursor, resumed: replayable },
      });
      if (last !== null && !replayable) {
        preamble += sseFrame({ id: head, event: 'reset', data: { head } });
      }
      if (!sub.sink.write(preamble)) throw new Error('The client is not reading.');
      opening.subscribers.add(sub);
      this.#startHeartbeat();
      this.#pump(workspaceId);
    } catch (error) {
      this.#remove(sub, opening);
      throw error;
    } finally {
      opening.pending -= 1;
      this.#teardownIfIdle(workspaceId, opening);
    }

    return {
      workspaceId,
      close: () => {
        if (sub.closed) return;
        this.#remove(sub, state);
        sub.sink.close();
      },
    };
  }

  #write(sub: Subscriber, chunk: string): void {
    if (sub.closed) return;
    let ok = false;
    try {
      ok = sub.sink.write(chunk);
    } catch {
      ok = false;
    }
    if (!ok) {
      // A slow or gone client: drop it; it reconnects with Last-Event-ID and catches up.
      const state = this.#workspaces.get(sub.workspaceId);
      if (state) this.#remove(sub, state);
      sub.sink.close();
    }
  }

  #remove(sub: Subscriber, state: WorkspaceState): void {
    if (sub.closed) return;
    sub.closed = true;
    this.#size -= 1;
    const count = this.countFor(sub.principalKey) - 1;
    if (count > 0) this.#perPrincipal.set(sub.principalKey, count);
    else this.#perPrincipal.delete(sub.principalKey);
    state.subscribers.delete(sub);
    this.#teardownIfIdle(sub.workspaceId, state);
  }

  /** Drops a workspace with no streams and no open() in flight, and its LISTEN. */
  #teardownIfIdle(workspaceId: string, state: WorkspaceState): void {
    if (state.subscribers.size > 0 || state.pending > 0) return;
    if (this.#workspaces.get(workspaceId) !== state) return;
    this.#workspaces.delete(workspaceId);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    if (state.touchTimer) clearTimeout(state.touchTimer);
    state.touchTimer = null;
    this.#listener?.unlisten(channelFor(workspaceId)).catch((error: unknown) => {
      this.#deps.logger.warn({ err: error }, 'live hub could not unlisten');
    });
    if (this.#workspaces.size === 0) this.#stopTimers();
  }

  #stopTimers(): void {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
    this.#stopPolling();
  }

  /** Reads and delivers the workspace's new entries. Coalesces concurrent wake-ups. */
  #pump(workspaceId: string): void {
    const state = this.#workspaces.get(workspaceId);
    if (!state || this.#closed) return;
    if (state.pumping) {
      state.again = true;
      return;
    }
    state.pumping = true;
    void this.#drain(workspaceId, state).finally(() => {
      state.pumping = false;
    });
  }

  async #drain(workspaceId: string, state: WorkspaceState): Promise<void> {
    try {
      do {
        state.again = false;
        if (state.subscribers.size === 0) return;
        let from = Number.POSITIVE_INFINITY;
        for (const sub of state.subscribers) from = Math.min(from, sub.cursor);
        const rows = await this.#deps.changesAfter(state.orgId, workspaceId, from, this.#batchSize);
        for (const row of rows) this.#deliver(state, row);
        if (rows.length === this.#batchSize) state.again = true;
      } while (state.again && !this.#closed);
    } catch (error) {
      this.#deps.logger.warn({ err: error }, 'live hub could not read the ledger; retrying');
      if (!state.retryTimer && !this.#closed) {
        state.retryTimer = setTimeout(() => {
          state.retryTimer = null;
          this.#pump(workspaceId);
        }, this.#errorRetryMs);
        state.retryTimer.unref();
      }
    }
  }

  #deliver(state: WorkspaceState, row: LiveMessage): void {
    const topics = topicsForLedgerType(row.type);
    for (const sub of state.subscribers) {
      if (row.seq <= sub.cursor) continue;
      sub.cursor = row.seq;
      let chunk = '';
      for (const topic of topics) {
        if (sub.topics.has(topic)) chunk += sseFrame({ id: row.seq, event: topic, data: row });
      }
      if (chunk) {
        this.#write(sub, chunk);
        sub.sentId = row.seq;
      }
    }
  }

  /**
   * A run wake-up (`{ t: 'run', id }`, D-105): changes without a ledger entry (a step started, a
   * run parked) reach `runs` subscribers as ID-less `touch` frames, coalesced per workspace;
   * knowledge progress (`{ t: 'knowledge', id }`, D-121) reaches `knowledge` subscribers alike.
   */
  #touch(workspaceId: string, payload: string): void {
    const state = this.#workspaces.get(workspaceId);
    if (!state || this.#closed) return;
    const touch = touchForNotification(payload);
    if (!touch?.subject) {
      // A member's bell (D-133): coalesced with the other touches, sent to that member only.
      const wake = notificationWakeOf(payload);
      if (!wake) return;
      state.wokenUsers.add(wake.userId);
      this.#scheduleTouchFlush(state);
      return;
    }
    const id = touch.subject.id;
    let subjects = state.touched.get(touch.topic);
    if (!subjects) {
      subjects = new Map();
      state.touched.set(touch.topic, subjects);
    }
    if (subjects.has(id) || state.touchedMany.has(touch.topic)) {
      // Already due in this flush.
    } else if (subjects.size >= TOUCH_MAX_SUBJECTS) {
      state.touchedMany.add(touch.topic);
      subjects.clear();
    } else subjects.set(id, touch);
    this.#scheduleTouchFlush(state);
  }

  #scheduleTouchFlush(state: WorkspaceState): void {
    if (state.touchTimer) return;
    state.touchTimer = setTimeout(() => {
      state.touchTimer = null;
      this.#flushTouches(state);
    }, this.#touchCoalesceMs);
    state.touchTimer.unref();
  }

  #flushTouches(state: WorkspaceState): void {
    const touches: LiveTouch[] = [
      ...[...state.touched.values()].flatMap((subjects) => [...subjects.values()]),
      ...[...state.touchedMany].map((topic) => ({ topic, subject: null })),
    ];
    const woken = new Set(state.wokenUsers);
    state.touched.clear();
    state.touchedMany.clear();
    state.wokenUsers.clear();
    const chunks = new Map<LiveTopic, string>();
    for (const touch of touches) {
      chunks.set(
        touch.topic,
        (chunks.get(touch.topic) ?? '') + sseFrame({ event: 'touch', data: touch }),
      );
    }
    if (chunks.size === 0 && woken.size === 0) return;
    const bell = sseFrame({ event: 'touch', data: { topic: 'notifications', subject: null } });
    for (const sub of [...state.subscribers]) {
      let chunk = '';
      for (const [topic, frames] of chunks) if (sub.topics.has(topic)) chunk += frames;
      if (sub.userId !== null && woken.has(sub.userId) && sub.topics.has('notifications'))
        chunk += bell;
      if (chunk) this.#write(sub, chunk);
    }
  }

  /** Ends every stream and the LISTEN connection (graceful shutdown). */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#stopTimers();
    for (const state of this.#workspaces.values()) {
      if (state.retryTimer) clearTimeout(state.retryTimer);
      if (state.touchTimer) clearTimeout(state.touchTimer);
      for (const sub of [...state.subscribers]) {
        this.#remove(sub, state);
        sub.sink.close();
      }
    }
    this.#workspaces.clear();
    const listener = this.#listener;
    this.#listener = null;
    await listener?.close();
  }
}
