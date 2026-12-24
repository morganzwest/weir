import { describe, expect, it } from 'vitest';
import {
  AGENT_COPY,
  AGENT_DEFAULTS,
  createAgentSchema,
  defaultSystemPrompt,
  formatMicroPence,
  formatPence,
  poundsToPence,
  setAgentAccessSchema,
  spendLevel,
  spendPercent,
  updateAgentSchema,
} from './agent';

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((i) => i.message) ?? [];

describe('createAgentSchema', () => {
  it('accepts the New agent dialog values and trims them', () => {
    const parsed = createAgentSchema.parse({
      name: '  Housekeeping Coordinator ',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      purpose: ' Books cleans. ',
      dailyBudgetPence: 1000,
      subscribes: ['guest.message.received', 'guest.message.received'],
      contractIds: ['ctr_a', 'ctr_a', 'ctr_b'],
    });
    expect(parsed.name).toBe('Housekeeping Coordinator');
    expect(parsed.purpose).toBe('Books cleans.');
    expect(parsed.subscribes).toEqual(['guest.message.received']);
    expect(parsed.contractIds).toEqual(['ctr_a', 'ctr_b']);
  });

  it('uses the prototype messages', () => {
    expect(
      messages(createAgentSchema.safeParse({ name: 'Ab', provider: 'openai', model: 'gpt-5' })),
    ).toEqual([AGENT_COPY.nameShort]);
    expect(
      messages(createAgentSchema.safeParse({ name: 'Agent', provider: 'cohere', model: 'x' })),
    ).toEqual([AGENT_COPY.modelMissing]);
    expect(
      messages(
        createAgentSchema.safeParse({
          name: 'Agent',
          provider: 'openai',
          model: 'gpt-5',
          subscribes: ['NotAnEvent'],
        }),
      ),
    ).toEqual([AGENT_COPY.listensTo]);
    expect(
      messages(
        createAgentSchema.safeParse({
          name: 'Agent',
          provider: 'openai',
          model: 'gpt-5',
          dailyBudgetPence: 50,
        }),
      ),
    ).toEqual([AGENT_COPY.budget]);
  });
});

describe('updateAgentSchema', () => {
  const valid = {
    expectedUpdatedAt: '2026-12-05T10:00:00.000Z',
    name: 'Guest Experience',
    purpose: '',
    provider: 'openai',
    model: 'gpt-5',
    systemPrompt: 'You are kind.',
    temperature: 0.3,
    maxTokens: 4000,
    dailyBudgetPence: 4000,
  };

  it('accepts temperatures in steps of 0.1 and normalises float noise', () => {
    expect(
      updateAgentSchema.parse({ ...valid, temperature: 0.30000000000000004 }).temperature,
    ).toBe(0.3);
    expect(messages(updateAgentSchema.safeParse({ ...valid, temperature: 0.35 }))).toEqual([
      AGENT_COPY.temperature,
    ]);
    expect(messages(updateAgentSchema.safeParse({ ...valid, temperature: 1.1 }))).toEqual([
      AGENT_COPY.temperature,
    ]);
  });

  it('keeps max tokens between 256 and 32,000', () => {
    expect(messages(updateAgentSchema.safeParse({ ...valid, maxTokens: 255 }))).toEqual([
      AGENT_COPY.maxTokens,
    ]);
    expect(messages(updateAgentSchema.safeParse({ ...valid, maxTokens: 32_001 }))).toEqual([
      AGENT_COPY.maxTokens,
    ]);
  });

  it('needs a system prompt', () => {
    expect(messages(updateAgentSchema.safeParse({ ...valid, systemPrompt: '  ' }))).toEqual([
      AGENT_COPY.promptEmpty,
    ]);
  });

  it('keeps tool calls per turn between 1 and 8, and may leave them out (D-267)', () => {
    expect(updateAgentSchema.parse(valid).maxToolCalls).toBeUndefined();
    expect(updateAgentSchema.parse({ ...valid, maxToolCalls: 8 }).maxToolCalls).toBe(8);
    for (const maxToolCalls of [0, 9, 2.5]) {
      expect(messages(updateAgentSchema.safeParse({ ...valid, maxToolCalls }))).toEqual([
        AGENT_COPY.maxToolCalls,
      ]);
    }
    expect(AGENT_DEFAULTS.maxToolCalls).toBe(3);
  });
});

describe('setAgentAccessSchema', () => {
  it('dedupes every list', () => {
    const parsed = setAgentAccessSchema.parse({
      expectedUpdatedAt: 'x',
      contractIds: ['ctr_a', 'ctr_a'],
      knowledgeSourceIds: ['ks_a', 'ks_a'],
      subscribes: ['a.b', 'a.b'],
    });
    expect(parsed).toMatchObject({
      contractIds: ['ctr_a'],
      knowledgeSourceIds: ['ks_a'],
      subscribes: ['a.b'],
    });
  });

  it('limits subscriptions to 20', () => {
    const subscribes = Array.from({ length: 21 }, (_, i) => `event.n${i}`);
    expect(
      messages(
        setAgentAccessSchema.safeParse({
          expectedUpdatedAt: 'x',
          contractIds: [],
          knowledgeSourceIds: [],
          subscribes,
        }),
      ),
    ).toEqual([AGENT_COPY.tooManySubscriptions]);
  });
});

describe('money helpers', () => {
  it('formats pence and micro-pence in pounds', () => {
    expect(formatPence(4000)).toBe('£40.00');
    expect(formatPence(123_456)).toBe('£1,234.56');
    expect(formatMicroPence(0)).toBe('£0.0000');
    // 1p = 1,000,000 micro-pence.
    expect(formatMicroPence(1_234_567)).toBe('£0.0123');
  });

  it('turns typed pounds into pence', () => {
    expect(poundsToPence('12.5')).toBe(1250);
    expect(poundsToPence(' 1 ')).toBe(100);
    expect(poundsToPence('')).toBeNull();
    expect(poundsToPence('ten')).toBeNull();
  });

  it('levels the spend bar at 70% and 90% and caps it at 100%', () => {
    const budget = 1000; // £10.00
    const at = (pence: number) => pence * 1_000_000;
    expect(spendLevel(at(700), budget)).toBe('ok');
    expect(spendLevel(at(701), budget)).toBe('warn');
    expect(spendLevel(at(901), budget)).toBe('bad');
    expect(spendPercent(at(500), budget)).toBe(50);
    expect(spendPercent(at(5000), budget)).toBe(100);
  });

  it('writes the default system prompt', () => {
    expect(defaultSystemPrompt('Ops', 'Runs things.')).toBe('You are Ops. Runs things.');
  });
});
