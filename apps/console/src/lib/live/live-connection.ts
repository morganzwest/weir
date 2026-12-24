// The console's live stream client (T1.7, FR-26, NFR-03, D-90). One connection per tab and
// workspace to the same-origin `/v1/stream` (session cookie), parsed with SseParser.
//
// - Reconnects after any failure with capped exponential backoff and full jitter, sending the
//   last event ID so the server replays what was missed.
// - Stops for good on 401: the session expired or was revoked (FR-15), so retrying cannot help;
//   onSignedOut sends the browser to sign-in (D-189).
// - Treats a stream silent for LIVE_STALL_MS (three missed heartbeats) as dead.
// - Reports `connecting` (first attempt), `live` (after `ready`) and `reconnecting`.

import {
  isLiveTopic,
  LIVE_BACKOFF,
  LIVE_STALL_MS,
  type LiveMessage,
  type LiveReady,
  type LiveTopic,
  type LiveTouch,
  liveMessageSchema,
  liveReadySchema,
  liveResetSchema,
  liveTouchSchema,
} from '@weir/schemas';
import { SseParser } from './sse-parser';

export type LiveStatus = 'connecting' | 'live' | 'reconnecting';

interface LiveConnectionHandlers {
  onStatus: (status: LiveStatus) => void;
  onReady: (ready: LiveReady) => void;
  onMessage: (topic: LiveTopic, message: LiveMessage) => void;
  /** The server could not replay what was missed: refetch everything shown. */
  onReset: () => void;
  /** Something changed without a ledger entry (D-105): refetch what shows that subject. */
  onTouch?: (touch: LiveTouch) => void;
  /** The stream answered 401: the session is gone. The connection has stopped (D-189). */
  onSignedOut?: () => void;
}

export interface LiveConnectionOptions extends LiveConnectionHandlers {
  workspaceId: string;
  topics: readonly LiveTopic[];
  /** Defaults to `/v1/stream` on the console origin. */
  endpoint?: string;
  fetch?: typeof fetch;
  random?: () => number;
  stallMs?: number;
  backoff?: { baseMs: number; maxMs: number };
}

/** Capped exponential backoff with full jitter: a delay in [0, min(max, base * 2^attempt)). */
export function reconnectDelay(
  attempt: number,
  { baseMs, maxMs }: { baseMs: number; maxMs: number } = LIVE_BACKOFF,
  random: () => number = Math.random,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.floor(random() * ceiling);
}

export class LiveConnection {
  readonly #options: LiveConnectionOptions;
  readonly #fetch: typeof fetch;
  #status: LiveStatus = 'connecting';
  #lastEventId = '';
  #attempt = 0;
  #abort: AbortController | null = null;
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #stallTimer: ReturnType<typeof setTimeout> | null = null;
  #stopped = true;

  constructor(options: LiveConnectionOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  get status(): LiveStatus {
    return this.#status;
  }

  get lastEventId(): string {
    return this.#lastEventId;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#clearTimers();
    this.#abort?.abort();
    this.#abort = null;
  }

  /** Drops the current stream and reconnects with backoff (for example when the browser goes offline). */
  drop(): void {
    this.#abort?.abort();
  }

  /** Skips the backoff wait (for example when the browser comes back online). */
  retryNow(): void {
    if (this.#stopped || this.#status === 'live' || !this.#retryTimer) return;
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    void this.#connect();
  }

  #setStatus(status: LiveStatus): void {
    if (this.#status === status) return;
    this.#status = status;
    this.#options.onStatus(status);
  }

  #clearTimers(): void {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    if (this.#stallTimer) clearTimeout(this.#stallTimer);
    this.#retryTimer = null;
    this.#stallTimer = null;
  }

  #url(): string {
    const params = new URLSearchParams({
      ws: this.#options.workspaceId,
      topics: this.#options.topics.join(','),
    });
    return `${this.#options.endpoint ?? '/v1/stream'}?${params.toString()}`;
  }

  #armStall(abort: AbortController): void {
    if (this.#stallTimer) clearTimeout(this.#stallTimer);
    this.#stallTimer = setTimeout(() => abort.abort(), this.#options.stallMs ?? LIVE_STALL_MS);
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    const abort = new AbortController();
    this.#abort = abort;
    const headers: Record<string, string> = { accept: 'text/event-stream' };
    if (this.#lastEventId) headers['last-event-id'] = this.#lastEventId;
    let signedOut = false;
    try {
      this.#armStall(abort);
      const response = await this.#fetch(this.#url(), {
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: abort.signal,
      });
      signedOut = response.status === 401;
      if (!response.ok || !response.body) throw new Error(`Stream refused (${response.status}).`);
      await this.#read(response.body, abort);
    } catch {
      // Network error, refusal, stall or stop: handled below.
    }
    if (this.#abort === abort) this.#abort = null;
    if (this.#stallTimer) clearTimeout(this.#stallTimer);
    this.#stallTimer = null;
    if (this.#stopped) return;
    if (signedOut) {
      this.stop();
      this.#options.onSignedOut?.();
      return;
    }
    this.#setStatus('reconnecting');
    const delay = reconnectDelay(this.#attempt, this.#options.backoff, this.#options.random);
    this.#attempt += 1;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      void this.#connect();
    }, delay);
  }

  async #read(body: ReadableStream<Uint8Array>, abort: AbortController): Promise<void> {
    const parser = new SseParser();
    const decoder = new TextDecoder();
    const reader = body.getReader();
    abort.signal.addEventListener('abort', () => {
      reader.cancel().catch(() => undefined);
    });
    for (;;) {
      const { value, done } = await reader.read();
      if (done || abort.signal.aborted) return;
      this.#armStall(abort);
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        this.#handle(event.event, event.data);
      }
      if (parser.lastEventId) this.#lastEventId = parser.lastEventId;
    }
  }

  #handle(name: string, data: string): void {
    let json: unknown;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    if (name === 'ready') {
      const ready = liveReadySchema.safeParse(json);
      if (!ready.success) return;
      this.#attempt = 0;
      this.#setStatus('live');
      this.#options.onReady(ready.data);
      return;
    }
    if (name === 'reset') {
      if (liveResetSchema.safeParse(json).success) this.#options.onReset();
      return;
    }
    if (name === 'touch') {
      const touch = liveTouchSchema.safeParse(json);
      if (touch.success) this.#options.onTouch?.(touch.data);
      return;
    }
    if (isLiveTopic(name)) {
      const message = liveMessageSchema.safeParse(json);
      if (message.success) this.#options.onMessage(name, message.data);
    }
  }
}
