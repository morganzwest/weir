// Server-Sent Events wire format (WHATWG HTML §9.2). Field values never contain line breaks here:
// IDs are decimal, event names are fixed words and data is one line of JSON (JSON.stringify
// escapes U+2028 and U+2029 is harmless for SSE, which splits on CR and LF only).

export interface SseFrame {
  id?: number;
  event: string;
  data: unknown;
}

/** One message: `id`, `event` and a single `data` line, ended by a blank line. */
export function sseFrame({ id, event, data }: SseFrame): string {
  const idLine = id === undefined ? '' : `id: ${id}\n`;
  return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Heartbeat: a comment, plus an `id` line when the client's cursor should move past entries it
 * was not sent (filtered by topic). A block with an `id` and no `data` updates the client's
 * last event ID without dispatching an event.
 */
export function sseHeartbeat(id?: number): string {
  return id === undefined ? ': keep-alive\n\n' : `: keep-alive\nid: ${id}\n\n`;
}

/** Reconnection delay hint for clients that use the browser's EventSource. */
export function sseRetry(ms: number): string {
  return `retry: ${Math.max(0, Math.floor(ms))}\n\n`;
}
