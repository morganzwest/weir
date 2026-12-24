import { describe, expect, it } from 'vitest';
import { messageOf, parseSse } from './stream';

describe('parseSse', () => {
  it('splits frames, keeps the unfinished tail and joins multi-line data', () => {
    const { frames, rest } = parseSse(
      'retry: 3000\n\nid: 7\nevent: runs\ndata: {"a":\ndata: 1}\n\n: keep-alive\n\nevent: rea',
    );
    expect(frames).toEqual([{ event: 'runs', id: '7', data: '{"a":\n1}' }]);
    expect(rest).toBe('event: rea');
  });

  it('accepts CRLF line endings and a heartbeat that carries only an id', () => {
    const { frames } = parseSse(': keep-alive\r\nid: 12\r\n\r\n');
    expect(frames).toEqual([{ event: 'message', id: '12', data: '' }]);
    const [frame] = frames;
    expect(frame && messageOf(frame)).toBeNull();
  });
});

describe('messageOf', () => {
  it('reads ready, entries, touches and resets, and ignores the rest', () => {
    expect(
      messageOf({
        event: 'ready',
        id: '10',
        data: '{"workspaceId":"ws_1","topics":["runs"],"head":10,"resumed":false}',
      }),
    ).toEqual({ kind: 'ready', workspaceId: 'ws_1', topics: ['runs'], head: 10, resumed: false });
    const entry = {
      seq: 11,
      type: 'run.completed',
      subject: { kind: 'run', id: 'run_1' },
      correlationId: null,
      ts: '2026-12-13T10:00:00.000Z',
    };
    expect(messageOf({ event: 'runs', id: '11', data: JSON.stringify(entry) })).toEqual({
      kind: 'entry',
      topic: 'runs',
      id: '11',
      entry,
    });
    expect(
      messageOf({ event: 'touch', id: undefined, data: '{"topic":"runs","subject":null}' }),
    ).toEqual({ kind: 'touch', topic: 'runs', subject: null });
    expect(messageOf({ event: 'reset', id: undefined, data: '{"head":40}' })).toEqual({
      kind: 'reset',
      head: 40,
    });
    expect(messageOf({ event: 'notifications', id: '1', data: '{}' })).toBeNull();
    expect(messageOf({ event: 'runs', id: '1', data: 'not json' })).toBeNull();
  });
});
