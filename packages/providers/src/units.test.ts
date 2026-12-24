// Tool name mapping (SPEC §7.4), error copy and Retry-After (D-118), the fakes (D-117, D-118) and
// the adapter factory from the environment.

import { PROVIDER_IDS } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { createModelAdapter, modelAdapterFactoryFromEnv } from './adapters';
import { ModelProviderError, parseRetryAfter } from './errors';
import {
  FAKE_STRUCTURED_TEXT,
  type FakeAdapterCall,
  fakeEmbedding,
  fakeEmbeddingTerms,
  fakeModelAdapter,
  fakeStructuredAnswer,
} from './fake';
import { SEEDED_PRICES } from './fixtures/price-list';
import { completionInput, EARLY_CHECKIN, embeddingInput } from './fixtures/wire/inputs';
import { priceBookFrom } from './pricing';
import { OUTPUT_TOOL_NAME, toolNameFor, toolNames } from './tool-names';

describe('tool names', () => {
  it('maps dots to underscores and back through the offered tools', () => {
    const names = toolNames('openai', [
      EARLY_CHECKIN,
      { ...EARLY_CHECKIN, name: 'maintenance.issue_report.create' },
    ]);
    expect(names.toProvider('booking.early_checkin.request')).toBe('booking_early_checkin_request');
    expect(names.toContract('maintenance_issue_report_create')).toBe(
      'maintenance.issue_report.create',
    );
    expect(names.toContract('refund_issue')).toBeUndefined();
    expect(toolNameFor('a.b.c')).toBe('a_b_c');
  });

  it('refuses collisions, the reserved output name and names providers would refuse', () => {
    const refuse = (names: string[]) => {
      try {
        toolNames(
          'anthropic',
          names.map((name) => ({ ...EARLY_CHECKIN, name })),
        );
      } catch (error) {
        expect(error).toBeInstanceOf(ModelProviderError);
        expect((error as ModelProviderError).kind).toBe('invalid_request');
        return;
      }
      throw new Error(`Expected ${names.join(', ')} to be refused.`);
    };
    refuse(['a.b_c', 'a_b.c']);
    refuse([OUTPUT_TOOL_NAME.replace('_', '.')]);
    refuse([`x.${'y'.repeat(63)}`]);
    refuse(['guest.check in']);
    expect(() => toolNames('anthropic', [EARLY_CHECKIN, EARLY_CHECKIN])).not.toThrow();
  });
});

describe('errors', () => {
  it('uses fixed copy per operation and never provider text', () => {
    expect(new ModelProviderError('anthropic', 'auth', { operation: 'complete' }).detail).toBe(
      'Anthropic refused the API key. Check it in Settings, Providers.',
    );
    expect(new ModelProviderError('google', 'rate_limit', { operation: 'complete' }).detail).toBe(
      'Google Gemini is limiting requests right now. Try again in a moment.',
    );
    expect(
      new ModelProviderError('openai', 'rate_limit', { operation: 'embed', retryable: false })
        .detail,
    ).toBe(
      'OpenAI says the account is over its limit. Try again later or raise the limit with OpenAI.',
    );
    expect(new ModelProviderError('mistral', 'overloaded', { operation: 'embed' }).detail).toBe(
      'Mistral is unavailable right now. Try again in a moment.',
    );
    expect(new ModelProviderError('openai', 'timeout', { operation: 'embed' }).detail).toBe(
      'OpenAI did not answer in time. Try again in a moment.',
    );
    expect(
      new ModelProviderError('azure', 'invalid_request', { operation: 'complete', status: 400 })
        .detail,
    ).toBe('Azure OpenAI rejected the model request (HTTP 400).');
    expect(new ModelProviderError('anthropic', 'unknown', { operation: 'complete' }).detail).toBe(
      'Anthropic sent an answer Weir could not read. Try again in a moment.',
    );
    // The D-117 test call copy is unchanged.
    expect(new ModelProviderError('openai', 'auth').detail).toBe(
      'The provider refused this key. Check it and try again.',
    );
  });

  it('lets a kind be made non-retryable (an exhausted quota)', () => {
    const quota = new ModelProviderError('openai', 'rate_limit', { retryable: false });
    expect([quota.kind, quota.retryable]).toEqual(['rate_limit', false]);
  });

  it('reads Retry-After as seconds or a date, capped at one hour', () => {
    const now = new Date('2026-12-05T10:00:00Z');
    expect(parseRetryAfter('12', now)).toBe(12_000);
    expect(parseRetryAfter('0.5', now)).toBe(500);
    expect(parseRetryAfter('Sat, 05 Dec 2026 10:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Sat, 05 Dec 2026 09:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('999999', now)).toBe(3_600_000);
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter('soon', now)).toBeUndefined();
  });
});

describe('fake adapters', () => {
  const prices = priceBookFrom(SEEDED_PRICES);

  it('answer from the script, add finish, model and cost, and log calls without text', async () => {
    const calls: FakeAdapterCall[] = [];
    const adapter = fakeModelAdapter('anthropic', {
      calls,
      prices,
      script: [
        {
          toolCalls: [{ name: EARLY_CHECKIN.name, args: { bookingRef: 'NQG-1042' } }],
          usage: { in: 1000, out: 1000 },
          raw: {},
        },
        () => {
          throw new ModelProviderError('anthropic', 'overloaded', { operation: 'complete' });
        },
      ],
    });
    const first = await adapter.complete(completionInput('toolCall', 'claude-sonnet-5-5'));
    expect(first).toMatchObject({
      finish: 'tool_calls',
      model: 'claude-sonnet-5-5',
      costMicroPence: 1_440_000,
    });
    await expect(
      adapter.complete(completionInput('text', 'claude-sonnet-5-5')),
    ).rejects.toMatchObject({ kind: 'overloaded' });
    const echo = await adapter.complete(completionInput('text', 'claude-unpriced'));
    expect([echo.text, echo.costMicroPence]).toEqual(['What time is check-in?', null]);
    expect(calls[0]).toEqual({
      kind: 'complete',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      messages: 3,
      tools: ['booking.early_checkin.request'],
      json: false,
    });
    expect(JSON.stringify(calls)).not.toContain('NQG-1042');
  });

  it('embed deterministically, except Anthropic which has no embeddings', async () => {
    expect(fakeModelAdapter('anthropic').embed).toBeUndefined();
    const adapter = fakeModelAdapter('openai', { prices });
    const a = await adapter.embed?.(embeddingInput('text-embedding-3-small', 8));
    const b = await adapter.embed?.(embeddingInput('text-embedding-3-small', 8));
    expect(a?.vectors).toEqual(b?.vectors);
    expect(a?.vectors[0]).toHaveLength(8);
    expect(a?.vectors[0]).not.toEqual(a?.vectors[1]);
    expect(Math.hypot(...(a?.vectors[0] ?? []))).toBeCloseTo(1, 10);
    expect(a?.costMicroPence).toBeGreaterThan(0);
    expect(fakeEmbedding('x', 1536)).toHaveLength(1536);
  });

  it('embeds a hashed bag of words, so texts sharing words are closer (D-122)', () => {
    const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * (b[i] ?? 0), 0);
    const query = fakeEmbedding('Can I check in early?', 1536);
    const checkIn = fakeEmbedding('Early check-in from 12:00 is free when ready.', 1536);
    const parking = fakeEmbedding('The nearest car park is Finsbury Square.', 1536);
    expect(cosine(query, checkIn)).toBeGreaterThan(cosine(query, parking));
    expect(cosine(query, query)).toBeCloseTo(1, 10);
    expect(fakeEmbedding('Refunds', 64)).toEqual(fakeEmbedding('refund', 64));
    expect(Math.hypot(...fakeEmbedding('?!', 16))).toBeCloseTo(1, 10);
    expect(fakeEmbeddingTerms('The refunds are being processed')).toEqual([
      'refund',
      'be',
      'process',
    ]);
  });

  it('answer a response schema with the smallest value that follows it (D-125)', async () => {
    const schema = {
      type: 'object',
      properties: {
        decision: { type: 'string', enum: ['approve_free', 'needs_review'] },
        reason: { type: 'string' },
        text: { type: 'string' },
        eta: { type: 'string' },
        slots: { type: 'integer', minimum: 1 },
      },
      required: ['decision', 'reason', 'eta', 'slots'],
    };
    const expected = {
      decision: 'approve_free',
      reason: FAKE_STRUCTURED_TEXT,
      eta: FAKE_STRUCTURED_TEXT,
      slots: 1,
    };
    expect(fakeStructuredAnswer(schema)).toEqual(expected);
    const adapter = fakeModelAdapter('openai');
    const answer = await adapter.complete({
      ...completionInput('text', 'gpt-5.5'),
      responseSchema: schema,
    });
    expect(answer.json).toEqual(expected);
    expect(JSON.parse(answer.text ?? '')).toEqual(expected);
    expect(answer.usage.in).toBeGreaterThan(0);
  });
});

describe('modelAdapterFactoryFromEnv', () => {
  it('gives live adapters by default and fakes for WEIR_MODEL_PROVIDERS=fake', async () => {
    expect(modelAdapterFactoryFromEnv({})).toBe(createModelAdapter);
    const factory = modelAdapterFactoryFromEnv({ WEIR_MODEL_PROVIDERS: 'fake' });
    for (const provider of PROVIDER_IDS) {
      const adapter = factory(provider, { apiKey: 'unused-fake-key' });
      expect(adapter.provider).toBe(provider);
      const result = await adapter.complete(completionInput('text', 'gpt-5'));
      // A turn without a script goes to the guest desk responder (D-124): a general question
      // with no knowledge in the prompt is handed to the team.
      expect(result.text).toBe('Let me check that with the team.');
    }
  });

  it('refuses fakes in production and unknown modes', () => {
    expect(() =>
      modelAdapterFactoryFromEnv({ WEIR_MODEL_PROVIDERS: 'fake', NODE_ENV: 'production' }),
    ).toThrow('not allowed in production');
    expect(() => modelAdapterFactoryFromEnv({ WEIR_MODEL_PROVIDERS: 'record' })).toThrow();
  });

  it('allows fakes in a production build only with WEIR_ALLOW_FAKE_MODELS=true (D-126)', async () => {
    for (const allow of [undefined, '', '1', 'yes', 'TRUE']) {
      expect(() =>
        modelAdapterFactoryFromEnv({
          WEIR_MODEL_PROVIDERS: 'fake',
          NODE_ENV: 'production',
          WEIR_ALLOW_FAKE_MODELS: allow,
        }),
      ).toThrow('not allowed in production');
    }
    const factory = modelAdapterFactoryFromEnv({
      WEIR_MODEL_PROVIDERS: 'fake',
      NODE_ENV: 'production',
      WEIR_ALLOW_FAKE_MODELS: 'true',
    });
    expect(factory).not.toBe(createModelAdapter);
    const result = await factory('anthropic', { apiKey: 'unused-fake-key' }).complete(
      completionInput('text', 'claude-sonnet-5-5'),
    );
    expect(result.text).toBe('Let me check that with the team.');
    // The flag alone never switches a live deployment to the fakes.
    expect(
      modelAdapterFactoryFromEnv({ NODE_ENV: 'production', WEIR_ALLOW_FAKE_MODELS: 'true' }),
    ).toBe(createModelAdapter);
  });
});
