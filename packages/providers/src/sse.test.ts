import { describe, expect, it } from 'vitest';
import { readSse, SSE_EVENT_MAX_CHARS, type SseMessage } from './sse';

/** A body delivered in pieces of `size` bytes, so lines and characters split across reads. */
function body(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

async function all(text: string, size = 3): Promise<SseMessage[]> {
  const out: SseMessage[] = [];
  for await (const message of readSse(body(text, size))) out.push(message);
  return out;
}

describe('readSse (D-271)', () => {
  it('reads named events and data across any read boundary, including split characters', async () => {
    const text =
      'event: message_start\ndata: {"a":1}\n\nevent: delta\ndata: {"text":"£25 fee"}\n\ndata: [DONE]\n\n';
    for (const size of [1, 2, 3, 7, 64]) {
      expect(await all(text, size)).toEqual([
        { event: 'message_start', data: '{"a":1}' },
        { event: 'delta', data: '{"text":"£25 fee"}' },
        { event: 'message', data: '[DONE]' },
      ]);
    }
  });

  it('accepts CRLF and CR line ends, comments, ids, retry hints and joined data lines', async () => {
    const text =
      ': keep-alive\r\nid: 7\r\nretry: 100\r\ndata: one\r\ndata: two\r\n\r\ndata:three\r\r';
    expect(await all(text)).toEqual([
      { event: 'message', data: 'one\ntwo' },
      { event: 'message', data: 'three' },
    ]);
  });

  it('dispatches nothing for a block without data and reads a last event without a blank line', async () => {
    expect(await all('event: ping\n\ndata: tail')).toEqual([{ event: 'message', data: 'tail' }]);
  });

  it('refuses an event larger than the limit', async () => {
    const text = `data: ${'x'.repeat(SSE_EVENT_MAX_CHARS + 1)}\n\n`;
    await expect(all(text, 4096)).rejects.toThrow('too large');
  });
});
