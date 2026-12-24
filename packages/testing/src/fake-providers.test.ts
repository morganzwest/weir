// The scripted fake providers (D-117, D-118): helpers build the answers integration tests script.

import { priceBookFrom } from '@weir/providers';
import { describe, expect, it } from 'vitest';
import {
  failingReply,
  jsonReply,
  scriptedProviders,
  textReply,
  toolCallReply,
} from './fake-providers';

const request = (model: string) => ({
  model,
  system: 'You are a guest assistant.',
  messages: [{ role: 'user' as const, content: 'Can I check in at 10:00?' }],
  temperature: 0.2,
  maxTokens: 256,
  signal: new AbortController().signal,
});

describe('scriptedProviders', () => {
  it('plays the script in order across providers and prices the answers', async () => {
    const prices = priceBookFrom([
      {
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        kind: 'chat',
        inPer1kGbp: '0.0008',
        outPer1kGbp: '0.004',
        effectiveFrom: '2026-01-01T00:00:00Z',
      },
    ]);
    const { adapters, calls, script } = scriptedProviders(
      [
        toolCallReply('booking.early_checkin.request', { bookingRef: 'NQG-1042' }),
        failingReply('openai', 'rate_limit'),
      ],
      { prices },
    );
    const first = await adapters.anthropic.complete(request('claude-haiku-5-5'));
    expect(first).toMatchObject({
      toolCalls: [{ name: 'booking.early_checkin.request', args: { bookingRef: 'NQG-1042' } }],
      finish: 'tool_calls',
      // 120 × 80,000 / 1000 + 40 × 400,000 / 1000
      costMicroPence: 25_600,
    });
    await expect(adapters.openai.complete(request('gpt-5'))).rejects.toMatchObject({
      kind: 'rate_limit',
      retryable: true,
    });
    script.push(jsonReply({ decision: 'approve' }), textReply('Check-in is from 15:00.'));
    expect((await adapters.google.complete(request('gemini-2.5-flash'))).json).toEqual({
      decision: 'approve',
    });
    expect((await adapters.mistral.complete(request('mistral-small'))).text).toBe(
      'Check-in is from 15:00.',
    );
    expect(calls.map((c) => c.provider)).toEqual(['anthropic', 'openai', 'google', 'mistral']);
  });

  it('embeds with the configured size', async () => {
    const { adapters } = scriptedProviders([], { embeddingDimensions: 16 });
    const result = await adapters.openai.embed?.({
      model: 'text-embedding-3-small',
      input: ['Late check-out until 13:00.'],
      signal: new AbortController().signal,
    });
    expect(result?.vectors[0]).toHaveLength(16);
  });
});
