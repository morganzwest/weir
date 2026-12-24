// The dedicated LISTEN connection for live updates (BUILD_PLAN §3.5, risk R6, D-90).
//
// One pg.Client per process, outside the pools: LISTEN state belongs to a session, and a pooled
// connection would hand it to the next borrower. The client connects lazily on the first listen(),
// re-issues every LISTEN after a reconnect, and reconnects with capped exponential backoff and full
// jitter when the connection drops or cannot be established. A keepalive query every 30 s, raced
// against a timeout, detects half-open connections that TCP alone would keep for hours: a query that
// does not answer in time counts as a lost connection.
//
// Notifications carry no tenant data (D-77: IDs only) and are handed to the caller as received;
// what a subscriber may see is decided by the caller, inside withTenant().

import pg from 'pg';
import { appUrl } from './client';

/** LISTEN names are identifiers: lower-case letters, digits, `_` and `:`, at most 63 bytes. */
const CHANNEL = /^[a-z][a-z0-9_:]{0,62}$/;

export interface NotificationListenerOptions {
  /** Called for every notification on a channel this listener holds. Must not throw. */
  onNotification: (channel: string, payload: string) => void;
  /** Called after each (re)connect, once every channel is listened to again. */
  onConnected?: () => void;
  /**
   * Called once per outage when the connection is lost or cannot be established (including the
   * first attempt); a reconnect is already scheduled. Not called again until onConnected has run.
   */
  onDisconnected?: (error: Error) => void;
  /** Connection string. Defaults to the app role (DATABASE_URL or configureDatabase()). */
  url?: string;
  /** Reconnect backoff bounds. */
  backoff?: { baseMs: number; maxMs: number };
  /** Interval of the keepalive query. */
  keepaliveMs?: number;
  /** How long a keepalive query may take before the connection counts as lost. Default 2x interval. */
  keepaliveTimeoutMs?: number;
  /** For tests: a deterministic jitter source in [0, 1). */
  random?: () => number;
}

export interface NotificationListener {
  /** Starts receiving notifications on `channel`. Resolves once listening (or queued while down). */
  listen: (channel: string) => Promise<void>;
  /** Stops receiving notifications on `channel`. */
  unlisten: (channel: string) => Promise<void>;
  /** True while the connection is up and every channel is listened to. */
  readonly connected: boolean;
  /** The channels currently held. */
  readonly channels: ReadonlySet<string>;
  /** Closes the connection for good. */
  close: () => Promise<void>;
}

export class InvalidChannelError extends Error {
  constructor() {
    super('Notification channel names are lower-case identifiers of at most 63 characters.');
    this.name = 'InvalidChannelError';
  }
}

/** Capped exponential backoff with full jitter: a random delay in [0, min(max, base * 2^n)). */
export function backoffDelay(
  attempt: number,
  { baseMs, maxMs }: { baseMs: number; maxMs: number },
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.floor(random() * ceiling);
}

const quote = (channel: string) => `"${channel}"`;

export function createNotificationListener(
  options: NotificationListenerOptions,
): NotificationListener {
  const backoff = options.backoff ?? { baseMs: 500, maxMs: 15_000 };
  const keepaliveMs = options.keepaliveMs ?? 30_000;
  const keepaliveTimeoutMs = options.keepaliveTimeoutMs ?? 2 * keepaliveMs;
  const random = options.random ?? Math.random;
  const channels = new Set<string>();

  let client: pg.Client | null = null;
  let connected = false;
  let connecting: Promise<void> | null = null;
  let closed = false;
  let attempt = 0;
  let retryTimer: NodeJS.Timeout | null = null;
  let keepaliveTimer: NodeJS.Timeout | null = null;
  let keepaliveInFlight = false;
  // True from creation until the first connect, and from a loss until the next connect: the
  // outage has not been reported yet. A failed first attempt is an outage too (the caller polls).
  let outageReported = false;

  function stopKeepalive(): void {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }

  function lost(current: pg.Client, error: Error): void {
    if (client !== current) return; // already handled
    client = null;
    const wasConnected = connected;
    keepaliveInFlight = false;
    connected = false;
    stopKeepalive();
    current.end().catch(() => undefined);
    if (closed) return;
    if (wasConnected || !outageReported) {
      outageReported = true;
      options.onDisconnected?.(error);
    }
    schedule();
  }

  function schedule(): void {
    if (closed || retryTimer) return;
    const delay = backoffDelay(attempt, backoff, random);
    attempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
    retryTimer.unref();
  }

  /** One keepalive query, raced against a timer: a half-open socket never answers or errors. */
  function keepalive(current: pg.Client): void {
    if (keepaliveInFlight || client !== current) return;
    keepaliveInFlight = true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Keepalive query did not answer within ${keepaliveTimeoutMs} ms.`)),
        keepaliveTimeoutMs,
      );
      timer.unref();
    });
    Promise.race([current.query('select 1'), timeout])
      .then(
        () => {
          if (client === current) keepaliveInFlight = false;
        },
        (error: unknown) =>
          lost(current, error instanceof Error ? error : new Error(String(error))),
      )
      .finally(() => clearTimeout(timer));
  }

  function connect(): Promise<void> {
    if (closed) return Promise.resolve();
    if (connecting) return connecting;
    connecting = (async () => {
      const current = new pg.Client({
        connectionString: options.url ?? appUrl(),
        application_name: 'weir-listen',
        keepAlive: true,
        keepAliveInitialDelayMillis: 10_000,
      });
      client = current;
      current.on('error', (error) => lost(current, error));
      current.on('end', () => lost(current, new Error('Connection ended.')));
      current.on('notification', (message) => {
        if (client === current && channels.has(message.channel)) {
          options.onNotification(message.channel, message.payload ?? '');
        }
      });
      try {
        await current.connect();
        for (const channel of channels) await current.query(`LISTEN ${quote(channel)}`);
      } catch (error) {
        lost(current, error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (client !== current || closed) return;
      connected = true;
      outageReported = false;
      attempt = 0;
      keepaliveTimer = setInterval(() => keepalive(current), keepaliveMs);
      keepaliveTimer.unref();
      options.onConnected?.();
    })().finally(() => {
      connecting = null;
    });
    return connecting;
  }

  return {
    get connected() {
      return connected;
    },
    get channels() {
      return channels;
    },
    async listen(channel) {
      if (!CHANNEL.test(channel)) throw new InvalidChannelError();
      if (closed || channels.has(channel)) return;
      channels.add(channel);
      if (connected && client) {
        const current = client;
        try {
          await current.query(`LISTEN ${quote(channel)}`);
        } catch (error) {
          // The reconnect re-issues every LISTEN in `channels`.
          lost(current, error instanceof Error ? error : new Error(String(error)));
        }
        return;
      }
      if (!client && !retryTimer) await connect();
      else if (connecting) await connecting;
    },
    async unlisten(channel) {
      if (!channels.delete(channel)) return;
      if (connected && client) {
        const current = client;
        await current
          .query(`UNLISTEN ${quote(channel)}`)
          .catch((error: unknown) =>
            lost(current, error instanceof Error ? error : new Error(String(error))),
          );
      }
    },
    async close() {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      stopKeepalive();
      const current = client;
      client = null;
      connected = false;
      channels.clear();
      if (current) await current.end().catch(() => undefined);
    },
  };
}
