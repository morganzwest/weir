import { describe, expect, it } from 'vitest';
import { SseParser } from './sse-parser';

describe('SseParser', () => {
  it('parses frames with id, event and data, and ignores comments', () => {
    const parser = new SseParser();
    const events = parser.push(
      'retry: 3000\n\n: keep-alive\n\nid: 4\nevent: events\ndata: {"seq":4}\n\n',
    );
    expect(events).toEqual([{ event: 'events', data: '{"seq":4}', lastEventId: '4' }]);
    expect(parser.retry).toBe(3000);
    expect(parser.lastEventId).toBe('4');
  });

  it('reassembles frames split across chunks, including a CRLF split between chunks', () => {
    const parser = new SseParser();
    expect(parser.push('id: 1\r')).toEqual([]);
    expect(parser.push('\nevent: ready\r\nda')).toEqual([]);
    expect(parser.push('ta: {}\r\n\r\n')).toEqual([
      { event: 'ready', data: '{}', lastEventId: '1' },
    ]);
  });

  it('joins multi-line data and defaults the event name to message', () => {
    const parser = new SseParser();
    expect(parser.push('data: a\ndata: b\n\n')).toEqual([
      { event: 'message', data: 'a\nb', lastEventId: '' },
    ]);
  });

  it('moves the last event ID on an id-only block without dispatching', () => {
    const parser = new SseParser();
    expect(parser.push(': keep-alive\nid: 9\n\n')).toEqual([]);
    expect(parser.lastEventId).toBe('9');
    expect(parser.push('event: runs\ndata: x\n\n')).toEqual([
      { event: 'runs', data: 'x', lastEventId: '9' },
    ]);
  });

  it('ignores ids with NUL and malformed retry values', () => {
    const parser = new SseParser();
    parser.push('id: 1\n\nid: a\u0000b\nretry: soon\n\n');
    expect(parser.lastEventId).toBe('1');
    expect(parser.retry).toBeNull();
  });
});
