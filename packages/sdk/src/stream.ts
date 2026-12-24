// Live updates from `GET /v1/stream` (SPEC FR-26, D-90, D-342): a small Server-Sent Events reader
// over fetch (no EventSource, so the API key goes in a header and it runs in Node, Deno, Bun and
// edge runtimes). It reconnects with full-jitter backoff, resumes with Last-Event-ID, and treats a
// stream that is silent for 45 seconds (three missed heartbeats) as dead.
//
// Messages carry IDs only (ledger sequence, type and subject); fetch details with the client.

/**
 * Topics an API key can follow: `ledger` needs `ledger:read`, the others `runs:read` (approvals
 * also `approvals:write`). Topics the key cannot read are left out; none left is a 403.
 */
export type StreamTopic = 'events' | 'runs' | 'approvals' | 'ledger';

/** What a ledger entry was about. */
export interface StreamSubject {
  kind: string;
  id: string;
  [key: string]: unknown;
}

/** A ledger entry on one of the topics: `seq` is also the resumable SSE id. */
export interface StreamEntry {
  seq: number;
  type: string;
  subject: StreamSubject;
  correlationId: string | null;
  ts: string;
}

export type StreamMessage =
  | { kind: 'ready'; workspaceId: string; topics: StreamTopic[]; head: number; resumed: boolean }
  | { kind: 'entry'; topic: StreamTopic; id: string; entry: StreamEntry }
  /** Something changed without a ledger entry (a step started); `subject` null means "many". */
  | { kind: 'touch'; topic: StreamTopic; subject: StreamSubject | null }
  /** Too much was missed: refetch whatever you show. The stream continues from `head`. */
  | { kind: 'reset'; head: number };

export interface StreamOptions {
  /** Default: events, runs and approvals. */
  topics?: StreamTopic[];
  /** Resume after this ledger sequence (the `id` of the last entry you handled). */
  lastEventId?: string;
  /** Stop following. The iterator then ends without an error. */
  signal?: AbortSignal;
  /** Reconnect after a dropped stream (default true). */
  reconnect?: boolean;
}

/** A parsed SSE frame. */
export interface SseFrame {
  event: string;
  data: string;
  id: string | undefined;
}

/**
 * Splits SSE text into frames. Keeps the unfinished tail in `buffer`. Comment lines (heartbeats)
 * produce no frame but still count as activity for the caller.
 */
export function parseSse(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  const normalised = buffer.replace(/\r\n?/g, '\n');
  const blocks = normalised.split('\n\n');
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    let event = 'message';
    let id: string | undefined;
    const data: string[] = [];
    let hasField = false;
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
      else if (field === 'id') id = value;
      else continue;
      hasField = true;
    }
    // A heartbeat may carry only an id: it still moves Last-Event-ID, but has no message.
    if (hasField) frames.push({ event, data: data.join('\n'), id });
  }
  return { frames, rest };
}

const TOPICS = new Set<string>(['events', 'runs', 'approvals', 'ledger']);

/** The message a frame stands for, or null for frames this SDK does not know. */
export function messageOf(frame: SseFrame): StreamMessage | null {
  let data: unknown;
  try {
    data = JSON.parse(frame.data);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  const value = data as Record<string, unknown>;
  switch (frame.event) {
    case 'ready':
      return {
        kind: 'ready',
        workspaceId: String(value.workspaceId),
        topics: (Array.isArray(value.topics) ? value.topics : []) as StreamTopic[],
        head: Number(value.head),
        resumed: value.resumed === true,
      };
    case 'reset':
      return { kind: 'reset', head: Number(value.head) };
    case 'touch':
      if (!TOPICS.has(String(value.topic))) return null;
      return {
        kind: 'touch',
        topic: value.topic as StreamTopic,
        subject: (value.subject ?? null) as StreamSubject | null,
      };
    default:
      if (!TOPICS.has(frame.event) || frame.id === undefined) return null;
      return {
        kind: 'entry',
        topic: frame.event as StreamTopic,
        id: frame.id,
        entry: value as unknown as StreamEntry,
      };
  }
}

/** Reconnect backoff and stall detection, as the console's live client uses (D-90). */
export const STREAM_TIMING = { baseMs: 1_000, maxMs: 30_000, stallMs: 45_000 } as const;
