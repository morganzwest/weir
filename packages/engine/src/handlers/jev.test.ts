// Jev decision step handler (D-309): asks Jev once, routes on one answer, retries only what can
// heal, and never writes (usage goes back to the advancer).

import { type JevAskInput, type JevClient, JevError } from '@weir/providers';
import type { FlowDefinition, FlowNodeOf, JevAnswer } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import type { JevDeps } from '../jev';
import { ProviderKeyError } from '../provider-keys';
import { runContext, stepDeps } from '../test/handler-context';
import { createJevHandler, jevRoute } from './jev';

type Cfg = FlowNodeOf<'jev'>['cfg'];

const baseCfg: Cfg = {
  state: '{{ event.data }}',
  questions: [
    { name: 'is_urgent', type: 'noul', instructions: 'Is {{ event.data.topic }} urgent?' },
    {
      name: 'department',
      type: 'choice',
      criteria: { billing: 'Money questions', rooms: 'Room questions' },
    },
  ],
};

function jevNode(cfg: Partial<Cfg> = {}): FlowNodeOf<'jev'> {
  return { id: 'n2', type: 'jev', name: 'Ask Jev', x: 0, y: 0, cfg: { ...baseCfg, ...cfg } };
}

const definition = (ports: string[]): FlowDefinition =>
  ({
    edges: ports.map((port) => ({ id: `n2-x-${port}`, from: 'n2', to: 'x', port })),
    nodes: [],
  }) as unknown as FlowDefinition;

function fakeJev(
  answers: Record<string, JevAnswer> | Error,
  options: { key?: JevDeps['keys'] } = {},
) {
  const calls: JevAskInput[] = [];
  const client: JevClient = {
    listModels: async () => [],
    async ask(input) {
      calls.push(input);
      if (answers instanceof Error) throw answers;
      return {
        model: 'jev-1.14.0',
        answers,
        usage: { model: 'jev-1.14.0', tokensIn: 1000, tokensOut: 4, costMicroPence: 3360 },
      };
    },
  };
  const keys = options.key ?? { resolve: async () => ({ apiKey: 'tsk_k', model: 'jev-latest' }) };
  return { calls, handler: createJevHandler({ jev: () => ({ client, keys }) }) };
}

const yes = (p: number): JevAnswer => ({ type: 'noul', noul: p, confidence: Math.max(p, 1 - p) });
const pick = (choice: string): JevAnswer => ({ type: 'choice', choice, confidence: 0.9 });

describe('Jev decision step', () => {
  it('asks once with the rendered state and instructions and returns answers and usage', async () => {
    const { calls, handler } = fakeJev({ is_urgent: yes(0.9), department: pick('rooms') });
    const context = runContext({ data: { topic: 'a leak' } });
    const outcome = await handler.run(jevNode(), context, stepDeps());
    expect(outcome).toMatchObject({
      kind: 'completed',
      port: 'out',
      output: {
        answers: { is_urgent: yes(0.9), department: pick('rooms') },
        model: 'jev-1.14.0',
        usage: { tokensIn: 1000, tokensOut: 4, costMicroPence: 3360 },
      },
      usage: { tokensIn: 1000, tokensOut: 4, costMicroPence: 3360 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.state).toEqual({ topic: 'a leak' });
    expect(calls[0]?.model).toBe('jev-latest');
    expect(calls[0]?.idempotencyKey).toBe(stepDeps().idempotencyKey);
    expect(calls[0]?.questions.is_urgent).toEqual({
      type: 'noul',
      instructions: 'Is a leak urgent?',
    });
    // Logs never carry the state or the answers.
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect(JSON.stringify(outcome.logs)).not.toContain('leak');
    expect(JSON.stringify(outcome.logs)).not.toContain('rooms');
  });

  it('routes yes or no on the threshold', async () => {
    const router = { question: 'is_urgent', atLeast: 0.7 };
    for (const [p, port] of [
      [0.7, 'yes'],
      [0.69, 'no'],
    ] as const) {
      const { handler } = fakeJev({ is_urgent: yes(p), department: pick('rooms') });
      const outcome = await handler.run(jevNode({ router }), runContext(), stepDeps());
      expect(outcome).toMatchObject({ kind: 'completed', port });
    }
  });

  it('routes a choice to its port, or other when unknown or unconnected', () => {
    const cfg = { ...baseCfg, router: { question: 'department' } };
    const connected = new Set(['choice:billing', 'choice:rooms', 'other']);
    expect(jevRoute(cfg, { department: pick('rooms') }, connected)).toBe('choice:rooms');
    expect(jevRoute(cfg, { department: pick('spa') }, connected)).toBe('other');
    expect(jevRoute(cfg, { department: pick('rooms') }, new Set(['other']))).toBe('other');
    expect(jevRoute(cfg, {}, connected)).toBeNull();
    expect(jevRoute(baseCfg, {}, connected)).toBe('out');
  });

  it('uses the connections of the definition when routing a choice', async () => {
    const { handler } = fakeJev({ is_urgent: yes(0.2), department: pick('billing') });
    const outcome = await handler.run(
      jevNode({ router: { question: 'department' } }),
      runContext({ definition: definition(['choice:billing', 'other']) }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'completed', port: 'choice:billing' });
  });

  it('retries rate limits and outages, but not a refused key or a bad request', async () => {
    for (const [error, retryable] of [
      [new JevError('rate_limit', { status: 429, retryAfterMs: 2000 }), true],
      [new JevError('unavailable', { status: 503 }), true],
      [new JevError('timeout'), true],
      [new JevError('auth', { status: 401 }), false],
      [new JevError('bad_request', { status: 422 }), false],
    ] as const) {
      const { handler } = fakeJev(error);
      const outcome = await handler.run(jevNode(), runContext(), stepDeps());
      expect(outcome).toMatchObject({ kind: 'failed', retryable, error: error.message });
    }
  });

  it('fails clearly, without retrying, when Jev is not set up with a key', async () => {
    const { calls, handler } = fakeJev({}, { key: { resolve: async () => null } });
    const outcome = await handler.run(jevNode(), runContext(), stepDeps());
    expect(outcome).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: 'Jev needs an API key. Add one in Settings > Model providers.',
    });
    expect(calls).toHaveLength(0);
  });

  it('retries a key the vault cannot open right now', async () => {
    const { handler } = fakeJev(
      {},
      {
        key: {
          resolve: async () => {
            throw new ProviderKeyError("Provider keys can't be read right now.", {
              retryable: true,
            });
          },
        },
      },
    );
    const outcome = await handler.run(jevNode(), runContext(), stepDeps());
    expect(outcome).toMatchObject({ kind: 'failed', retryable: true });
  });

  it('fails without calling Jev when the state is empty, and counts usage of a partial answer', async () => {
    const empty = fakeJev({});
    const outcome = await empty.handler.run(
      jevNode({ state: '{{ event.data.missing }}' }),
      runContext({ data: {} }),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'failed', retryable: false });
    expect(empty.calls).toHaveLength(0);

    const partial = fakeJev({ is_urgent: yes(0.5) });
    const missing = await partial.handler.run(jevNode(), runContext(), stepDeps());
    expect(missing).toMatchObject({
      kind: 'failed',
      retryable: true,
      usage: { tokensIn: 1000, costMicroPence: 3360 },
    });
  });
});
