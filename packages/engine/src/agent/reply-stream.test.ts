import type { OrgId, TenantCtx } from '@weir/db';
import {
  type CompletionRequest,
  type FakeAdapterCall,
  type FakeCompletion,
  fakeModelAdapter,
  ModelProviderError,
} from '@weir/providers';
import { describe, expect, it } from 'vitest';
import { createPiiMasker } from './pii-mask';
import {
  callReplyModel,
  conversationStreams,
  createReplyStream,
  createStreamUnmasker,
  type LiveReply,
  type ReplyStreamSink,
} from './reply-stream';

const masker = () => {
  const m = createPiiMasker({
    enabled: true,
    fields: ['guestName', 'email'],
    data: { guestName: 'Maya Lindqvist', email: 'maya@example.com' },
  });
  // Placeholders are known once the prompt was masked.
  m.mask('Maya Lindqvist maya@example.com');
  return m;
};

/** Feeds `text` in pieces of `size` and returns what each push released. */
function feed(text: string, size: number) {
  const unmasker = createStreamUnmasker(masker());
  const released: string[] = [];
  for (let at = 0; at < text.length; at += size) {
    released.push(unmasker.push(text.slice(at, at + size)));
  }
  released.push(unmasker.end());
  return released;
}

describe('createStreamUnmasker (D-272)', () => {
  const written = 'Hi [guestName.first], I have sent it to [email]. See [1] or [Room 4].';
  const shown = 'Hi Maya, I have sent it to maya@example.com. See [1] or [Room 4].';

  it('releases the unmasked reply whatever the pieces, never part of a placeholder', () => {
    for (const size of [1, 2, 3, 5, 8, 13, 100]) {
      const released = feed(written, size);
      expect(released.join('')).toBe(shown);
      for (const piece of released) {
        expect(piece).not.toMatch(/\[(g|gu|gue|guest|email|e|em)[^\]]*$/);
        expect(piece).not.toContain('[guestName');
        expect(piece).not.toContain('[email]');
      }
    }
  });

  it('holds an opening bracket only while it can still be a placeholder', () => {
    const unmasker = createStreamUnmasker(masker());
    expect(unmasker.push('Dear [gue')).toBe('Dear ');
    expect(unmasker.push('stName.first')).toBe('');
    expect(unmasker.push('], welcome')).toBe('Maya, welcome');
    // A bracket followed by a space can no longer be a placeholder.
    expect(unmasker.push(' [ok then')).toBe(' [ok then');
    expect(unmasker.push(' [')).toBe(' ');
    expect(unmasker.end()).toBe('[');
  });

  it('changes nothing when masking is off', () => {
    const unmasker = createStreamUnmasker(
      createPiiMasker({ enabled: false, fields: [], data: {} }),
    );
    expect(unmasker.push('Hello [gu')).toBe('Hello ');
    expect(unmasker.push('estName]')).toBe('[guestName]');
  });
});

interface Call {
  kind: 'write' | 'discard';
  text?: string;
  at: number;
}

/** A sink, a clock and a scheduler the test moves by hand. */
function harness(options: { writeDelay?: boolean } = {}) {
  let now = 0;
  const calls: Call[] = [];
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const pending: (() => void)[] = [];
  const sink: ReplyStreamSink = {
    write: (text) => {
      calls.push({ kind: 'write', text, at: now });
      if (!options.writeDelay) return Promise.resolve();
      return new Promise<void>((resolve) => pending.push(resolve));
    },
    discard: () => {
      calls.push({ kind: 'discard', at: now });
      return Promise.resolve();
    },
  };
  const stream = createReplyStream(masker(), {
    sink,
    clock: { now: () => new Date(now) },
    throttleMs: 150,
    schedule: (run, ms) => {
      const timer = { at: now + ms, run, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const advance = async (ms: number) => {
    now += ms;
    for (const timer of timers.filter((t) => !t.cancelled && t.at <= now)) {
      timer.cancelled = true;
      timer.run();
    }
    await Promise.resolve();
  };
  const settleWrites = async () => {
    for (const resolve of pending.splice(0)) resolve();
    await new Promise((r) => setTimeout(r, 0));
  };
  return { stream, calls, advance, settleWrites };
}

describe('createReplyStream (D-272, D-273)', () => {
  it('writes the first text at once, then at most once per 150 ms, newest text wins', async () => {
    const { stream, calls, advance } = harness();
    stream.push('Hello');
    stream.push(' [guestName');
    await advance(0);
    expect(calls).toEqual([{ kind: 'write', text: 'Hello', at: 0 }]);
    await advance(40);
    stream.push('.first], your room');
    stream.push(' is ready');
    await advance(50);
    expect(calls).toHaveLength(1);
    await advance(60);
    // One trailing write at 150 ms with everything so far, unmasked.
    expect(calls).toEqual([
      { kind: 'write', text: 'Hello', at: 0 },
      { kind: 'write', text: 'Hello Maya, your room is ready', at: 150 },
    ]);
    stream.push('.');
    await stream.finish();
    expect(calls.at(-1)).toEqual({
      kind: 'write',
      text: 'Hello Maya, your room is ready.',
      at: 150,
    });
    // Nothing after the end.
    stream.push(' More');
    await advance(500);
    expect(calls).toHaveLength(3);
  });

  it('never runs two writes at once and skips leading whitespace and empty text', async () => {
    const { stream, calls, advance, settleWrites } = harness({ writeDelay: true });
    stream.push('  ');
    await advance(0);
    expect(calls).toEqual([]);
    stream.push('One');
    await advance(0);
    expect(calls).toEqual([{ kind: 'write', text: 'One', at: 0 }]);
    stream.push(' two');
    await advance(500);
    // The first write is still in flight.
    expect(calls).toHaveLength(1);
    await settleWrites();
    expect(calls.map((c) => c.text)).toEqual(['One', 'One two']);
    const finished = stream.finish();
    await settleWrites();
    await finished;
    expect(calls).toHaveLength(2);
  });

  it('discards what was shown when the model fails part way, and nothing if nothing was', async () => {
    const shown = harness();
    shown.stream.push('Check-in is');
    await shown.advance(0);
    await shown.stream.discard();
    expect(shown.calls.map((c) => c.kind)).toEqual(['write', 'discard']);

    const silent = harness();
    silent.stream.push('[guestN');
    await silent.advance(0);
    await silent.stream.discard();
    expect(silent.calls).toEqual([]);
  });

  it('stops live updates after a failed write, never failing the turn', async () => {
    const errors: unknown[] = [];
    let writes = 0;
    const stream = createReplyStream(masker(), {
      sink: {
        write: () => {
          writes += 1;
          return Promise.reject(new Error('database unavailable'));
        },
        discard: () => Promise.resolve(),
      },
      clock: { now: () => new Date(0) },
      onError: (error) => errors.push(error),
    });
    stream.push('Hello');
    await new Promise((r) => setTimeout(r, 0));
    stream.push(' there');
    await expect(stream.finish()).resolves.toBeUndefined();
    expect(writes).toBe(1);
    expect(errors).toHaveLength(1);
  });
});

describe('conversationStreams (D-272)', () => {
  it('streams web chat and Playground conversations only', () => {
    expect(conversationStreams('play-abc12345')).toBe(true);
    expect(conversationStreams('widget_conversation_1')).toBe(true);
    expect(conversationStreams('hubspot-1-2')).toBe(false);
    expect(conversationStreams(null)).toBe(false);
  });
});

describe('callReplyModel (D-272)', () => {
  const ORG = 'org_01h455vb4pex5vsknk084sn02q' as OrgId;
  const tenant = { orgId: ORG, workspaceIds: [], actor: { kind: 'system', id: 't', label: 'T' } };

  function setup(script: FakeCompletion[], withStream = true) {
    const calls: FakeAdapterCall[] = [];
    const sunk: string[] = [];
    const adapter = fakeModelAdapter('anthropic', { script, calls, streamChunkChars: 4 });
    if (!withStream) delete adapter.stream;
    const deps = {
      keys: { resolve: async () => ({ provider: 'anthropic', apiKey: 'k', endpoint: null }) },
      adapters: () => adapter,
      fakeProviders: false,
      clock: { now: () => new Date(0) },
      replySink: (): ReplyStreamSink => ({
        write: async (text) => {
          sunk.push(text);
        },
        discard: async () => {
          sunk.push('<discarded>');
        },
      }),
    } as unknown as Parameters<typeof callReplyModel>[3];
    const live = (conversationId: string | null): LiveReply => ({
      tenant: tenant as unknown as TenantCtx,
      turnId: 'turn_01h455vb4pex5vsknk084sn02q',
      workspaceId: 'ws_01h455vb4pex5vsknk084sn02q',
      conversationId,
      masker: masker(),
    });
    const request = {
      system: 'Be brief.',
      messages: [{ role: 'user' as const, content: 'When is check-in?' }],
      temperature: 0.2,
      maxTokens: 200,
      signal: new AbortController().signal,
    };
    const target = { provider: 'anthropic' as const, model: 'claude-sonnet-5-5' };
    return { calls, sunk, deps, live, request, target };
  }
  const answer = (text: string) => ({ text, usage: { in: 1, out: 1 }, raw: {} });

  it('streams a web chat answer that offers no tools', async () => {
    const t = setup([answer('Hi [guestName.first], from 15:00.')]);
    const result = await callReplyModel(t.target, t.request, ORG, t.deps, t.live('play-x1234567'));
    expect(result.text).toBe('Hi [guestName.first], from 15:00.');
    expect(t.calls[0]).toMatchObject({ stream: true });
    expect(t.sunk.at(-1)).toBe('Hi Maya, from 15:00.');
    expect(t.sunk.join(' ')).not.toContain('[guestName');
  });

  it('does not stream calls that offer tools or ask for JSON, HubSpot, or without a conversation', async () => {
    const tool = {
      name: 'booking.amend',
      description: 'Amend',
      parameters: { type: 'object', properties: {} },
    };
    const cases: [Partial<Omit<CompletionRequest, 'model'>>, string | null][] = [
      [{ tools: [tool] }, 'play-x1234567'],
      [{ responseSchema: { type: 'object', properties: {} } }, 'play-x1234567'],
      [{}, 'hubspot-1-2'],
      [{}, null],
    ];
    for (const [request, conversation] of cases) {
      const t = setup([answer('Hello')]);
      await callReplyModel(
        t.target,
        { ...t.request, ...request },
        ORG,
        t.deps,
        t.live(conversation),
      );
      expect(t.calls[0]).not.toHaveProperty('stream');
      expect(t.sunk).toEqual([]);
    }
    const t = setup([answer('Hello')]);
    await callReplyModel(t.target, t.request, ORG, t.deps, null);
    expect(t.calls[0]).not.toHaveProperty('stream');
  });

  it('answers whole when the adapter cannot stream', async () => {
    const t = setup([answer('Hello there')], false);
    const result = await callReplyModel(t.target, t.request, ORG, t.deps, t.live('play-x1234567'));
    expect(result.text).toBe('Hello there');
    expect(t.sunk).toEqual([]);
  });

  it('discards what was shown and rethrows when the model fails part way', async () => {
    const error = new ModelProviderError('anthropic', 'overloaded');
    const t = setup([{ deltas: ['Check-in is from'], error }]);
    await expect(
      callReplyModel(t.target, t.request, ORG, t.deps, t.live('play-x1234567')),
    ).rejects.toBe(error);
    expect(t.sunk).toEqual(['Check-in is from', '<discarded>']);
  });
});
