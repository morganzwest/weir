// Server-Sent Events reader for streamed completions (D-271), after the WHATWG HTML event stream
// format: lines end in CRLF, LF or CR; `event` names the next message, `data` lines join with a
// line feed, a blank line dispatches, `:` starts a comment, and `id` and `retry` are ignored (a
// completion stream is never resumed). A last message without its blank line is still read, as
// some providers end the body straight after it. Pure: no I/O beyond the given body.

export interface SseMessage {
  /** `message` when the provider named none. */
  event: string;
  data: string;
}

/** Largest single event read (a provider's chunk is a few kilobytes at most). */
export const SSE_EVENT_MAX_CHARS = 1024 * 1024;

/** Thrown when an event is larger than SSE_EVENT_MAX_CHARS; the adapter treats it as unreadable. */
export class SseTooLargeError extends Error {
  constructor() {
    super('The event stream sent an event that is too large.');
    this.name = 'SseTooLargeError';
  }
}

/** Yields each message of `body` in order. Read errors are thrown as they come. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const decoder = new TextDecoder('utf-8');
  const reader = body.getReader();
  let buffer = '';
  let event = '';
  let data: string[] = [];
  let size = 0;
  // A CR at the end of a read may be the first half of a CRLF split across reads.
  let pendingCr = false;
  let finished = false;

  const line = (text: string): SseMessage | null => {
    if (text === '') {
      const message = data.length > 0 ? { event: event || 'message', data: data.join('\n') } : null;
      event = '';
      data = [];
      size = 0;
      return message;
    }
    if (text.startsWith(':')) return null;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') {
      size += value.length + 1;
      if (size > SSE_EVENT_MAX_CHARS) throw new SseTooLargeError();
      data.push(value);
    }
    return null;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      if (pendingCr && buffer.startsWith('\n')) buffer = buffer.slice(1);
      pendingCr = false;
      for (;;) {
        const end = buffer.search(/[\r\n]/);
        if (end === -1) break;
        if (buffer[end] === '\r' && end === buffer.length - 1 && !done) {
          // Wait for the next read to tell a lone CR from a CRLF.
          pendingCr = true;
          const message = line(buffer.slice(0, end));
          buffer = '';
          if (message) yield message;
          break;
        }
        const crlf = buffer[end] === '\r' && buffer[end + 1] === '\n';
        const message = line(buffer.slice(0, end));
        buffer = buffer.slice(end + (crlf ? 2 : 1));
        if (message) yield message;
      }
      if (buffer.length > SSE_EVENT_MAX_CHARS) throw new SseTooLargeError();
      if (done) break;
    }
    finished = true;
    if (buffer !== '') {
      const message = line(buffer);
      if (message) yield message;
    }
    const last = line('');
    if (last) yield last;
  } finally {
    // A consumer that stops early (or a failure) frees the connection.
    if (finished) reader.releaseLock();
    else await reader.cancel().catch(() => undefined);
  }
}
