import { describe, expect, it } from 'vitest';
import type { CompletionRequest } from './adapter';
import { ModelProviderError } from './errors';
import { type FakeAdapterCall, fakeModelAdapter } from './fake';

const request = (content: string): CompletionRequest => ({
  model: 'claude-sonnet-5-5',
  system: 'Answer briefly.',
  messages: [{ role: 'user', content }],
  temperature: 0.2,
  maxTokens: 256,
  signal: new AbortController().signal,
});

describe('fake adapter streaming (D-271)', () => {
  it('streams the scripted answer in pieces and resolves with it whole', async () => {
    const calls: FakeAdapterCall[] = [];
    const adapter = fakeModelAdapter('anthropic', {
      calls,
      streamChunkChars: 5,
      script: [{ text: 'Check-in is from 15:00.', usage: { in: 10, out: 6 }, raw: {} }],
    });
    const deltas: string[] = [];
    const result = await adapter.stream?.(request('When?'), { onText: (d) => deltas.push(d) });
    expect(deltas).toEqual(['Check', '-in i', 's fro', 'm 15:', '00.']);
    expect(result?.text).toBe('Check-in is from 15:00.');
    expect(result?.finish).toBe('stop');
    expect(calls).toEqual([expect.objectContaining({ kind: 'complete', stream: true })]);
  });

  it('a scripted stream failure sends its deltas, then fails; complete fails at once', async () => {
    const error = new ModelProviderError('anthropic', 'overloaded');
    const adapter = fakeModelAdapter('anthropic', {
      script: [
        { deltas: ['Check-in ', 'is fr'], error },
        { deltas: ['ignored'], error },
      ],
    });
    const deltas: string[] = [];
    await expect(
      adapter.stream?.(request('When?'), { onText: (d) => deltas.push(d) }),
    ).rejects.toBe(error);
    expect(deltas).toEqual(['Check-in ', 'is fr']);
    await expect(adapter.complete(request('When?'))).rejects.toBe(error);
  });

  it('echoes the last message when nothing is scripted', async () => {
    const adapter = fakeModelAdapter('openai', { streamChunkChars: 100 });
    const deltas: string[] = [];
    const result = await adapter.stream?.(request('Hello there'), {
      onText: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(['Hello there']);
    expect(result?.text).toBe('Hello there');
  });
});
