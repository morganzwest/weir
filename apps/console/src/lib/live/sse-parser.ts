// Incremental Server-Sent Events parser (WHATWG HTML §9.2.6), for the console's fetch-based live
// client. fetch rather than EventSource: it can send Last-Event-ID on every reconnect, see the
// HTTP status, and notice a silent connection (D-90).

export interface SseEvent {
  event: string;
  data: string;
  /** The last event ID after this event (may come from an earlier frame). */
  lastEventId: string;
}

export class SseParser {
  #buffer = '';
  #data: string[] = [];
  #event = '';
  #idBuffer = '';
  #lastEventId = '';
  #retry: number | null = null;
  #pendingCr = false;

  /** The last event ID the stream has set (what to send as Last-Event-ID). */
  get lastEventId(): string {
    return this.#lastEventId;
  }

  /** The latest `retry:` value, if any. */
  get retry(): number | null {
    return this.#retry;
  }

  /** Feeds decoded text; returns the events completed by it. */
  push(chunk: string): SseEvent[] {
    const events: SseEvent[] = [];
    let text = chunk;
    // A CR at the end of the previous chunk already ended a line; drop the LF of its CRLF.
    if (this.#pendingCr && text.startsWith('\n')) text = text.slice(1);
    this.#pendingCr = false;
    this.#buffer += text;

    let start = 0;
    for (let i = 0; i < this.#buffer.length; i += 1) {
      const char = this.#buffer[i];
      if (char !== '\n' && char !== '\r') continue;
      const line = this.#buffer.slice(start, i);
      if (char === '\r') {
        if (i + 1 < this.#buffer.length) {
          if (this.#buffer[i + 1] === '\n') i += 1;
        } else {
          this.#pendingCr = true;
        }
      }
      start = i + 1;
      const event = this.#line(line);
      if (event) events.push(event);
    }
    this.#buffer = this.#buffer.slice(start);
    return events;
  }

  #line(line: string): SseEvent | null {
    if (line === '') return this.#dispatch();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'data':
        this.#data.push(value);
        break;
      case 'event':
        this.#event = value;
        break;
      case 'id':
        if (!value.includes('\u0000')) this.#idBuffer = value;
        break;
      case 'retry':
        if (/^[0-9]+$/.test(value)) this.#retry = Number(value);
        break;
      default:
        break;
    }
    return null;
  }

  #dispatch(): SseEvent | null {
    this.#lastEventId = this.#idBuffer;
    if (this.#data.length === 0) {
      this.#event = '';
      return null;
    }
    const event: SseEvent = {
      event: this.#event || 'message',
      data: this.#data.join('\n'),
      lastEventId: this.#lastEventId,
    };
    this.#data = [];
    this.#event = '';
    return event;
  }
}
