import type { StepAgent } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { mergeStepAgent } from './agent-usage';

const call = (overrides: Partial<StepAgent> = {}): StepAgent => ({
  agentId: 'ag_01h455vb4pex5vsknk084sn02q',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  temperature: 0.2,
  promptHash: 'a'.repeat(64),
  retrievedChunkIds: [],
  tokensIn: 1000,
  tokensOut: 100,
  costMicroPence: 50_000,
  calls: 1,
  ...overrides,
});

describe('agent usage across attempts (D-125)', () => {
  it('starts from the first attempt', () => {
    expect(mergeStepAgent(null, call())).toEqual(call());
    const { calls: _calls, ...withoutCalls } = call();
    expect(mergeStepAgent(undefined, withoutCalls).calls).toBe(1);
  });

  it('sums tokens, cost and calls, and keeps the latest model and prompt', () => {
    const merged = mergeStepAgent(
      call(),
      call({ model: 'gpt-5.5', provider: 'openai', promptHash: 'b'.repeat(64), tokensIn: 10 }),
    );
    expect(merged).toMatchObject({
      provider: 'openai',
      model: 'gpt-5.5',
      promptHash: 'b'.repeat(64),
      tokensIn: 1010,
      tokensOut: 200,
      costMicroPence: 100_000,
      calls: 2,
    });
  });

  it('ignores a stored record that is not a step agent record', () => {
    expect(mergeStepAgent({ tokensIn: 'lots' }, call())).toEqual(call());
  });
});

describe('unknown cost across attempts (D-129)', () => {
  it('keeps the step marked once any attempt had an unknown cost', () => {
    expect(mergeStepAgent(call({ costUnknown: true }), call()).costUnknown).toBe(true);
    expect(mergeStepAgent(call(), call({ costUnknown: true })).costUnknown).toBe(true);
    expect(mergeStepAgent(call(), call()).costUnknown).toBeUndefined();
  });
});
