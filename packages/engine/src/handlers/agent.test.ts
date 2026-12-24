import type { AgentId } from '@weir/db';
import type { CompletionRequest } from '@weir/providers';
import { DEFAULT_REPLY_STYLE, type RetrievalResult } from '@weir/schemas';
import { failingReply, jsonReply, scriptedProviders, textReply } from '@weir/testing';
import { describe, expect, it } from 'vitest';
import { AGENT_STEP_OUTPUT_COPY } from '../agent/step-output';
import type { AgentStepDeps, AgentStepSetup } from '../agent/step-setup';
import type { KnowledgeRetriever } from '../knowledge-retrieval';
import type { ProviderKeyResolver } from '../provider-keys';
import { stepContext, stepDeps, stepNode } from '../test/step-fixtures';
import type { StepDeps } from '../types';
import { AGENT_STEP_COPY, createAgentStepHandler } from './agent';

const AGENT = 'ag_01h455vb4pex5vsknk084sn02q' as AgentId;
const KS = 'ks_01h455vb4pex5vsknk084sn02a';
const CHUNK = 'chk_01h455vb4pex5vsknk084sn02c';
const DECISIONS = ['approve_free', 'approve_with_fee', 'needs_review'];

const agent = (overrides: Partial<NonNullable<AgentStepSetup['agent']>> = {}) => ({
  id: AGENT,
  name: 'Operations',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  systemPrompt: 'You run operations.',
  temperature: 0.2,
  maxTokens: 800,
  dailyBudgetPence: 1000,
  replyStyle: DEFAULT_REPLY_STYLE,
  status: 'active' as const,
  deleted: false,
  ...overrides,
});

const setup = (overrides: Partial<AgentStepSetup> = {}): AgentStepSetup => ({
  agent: agent(),
  redactPii: true,
  piiFields: ['guestName'],
  fallbackModel: null,
  spentMicroPence: 0,
  sources: [{ id: KS, kind: 'upload', config: {} }],
  ...overrides,
});

const keys: ProviderKeyResolver = {
  resolve: async (_org, provider) => ({
    provider,
    apiKey: `test-${provider}`,
    routing: 'eu',
    endpoint: null,
  }),
};

const retrieval: RetrievalResult = {
  chunks: [
    {
      id: CHUNK,
      sourceId: KS,
      sourceName: 'Check-in policy',
      documentId: 'kdoc_01h455vb4pex5vsknk084sn02d',
      documentTitle: 'Check-in policy',
      title: 'Check-in policy §2.1',
      text: 'Early check-in from 12:00 is free when the apartment is ready.',
      score: 0.92,
      vectorRank: 1,
      textRank: 1,
    },
  ],
  mode: 'hybrid',
  sourceIds: [KS],
  keywordOnlyModels: [],
} as RetrievalResult;

function world(script: Parameters<typeof scriptedProviders>[0], s: AgentStepSetup = setup()) {
  const providers = scriptedProviders(script);
  const requests: CompletionRequest[] = [];
  const queries: Parameters<KnowledgeRetriever>[0][] = [];
  const deps: AgentStepDeps = {
    load: async () => s,
    keys,
    adapters: (provider) => {
      const adapter = providers.adapters[provider];
      return {
        ...adapter,
        complete: (request) => {
          requests.push(request);
          return adapter.complete(request);
        },
      };
    },
    fakeProviders: false,
    retriever: async (input) => {
      queries.push(input);
      return retrieval;
    },
  };
  return { handler: createAgentStepHandler(deps), providers, requests, queries };
}

const node = (cfg: Partial<{ outputSchema: Record<string, unknown>; instruction: string }> = {}) =>
  stepNode(
    'agent',
    {
      agentId: AGENT,
      instruction: cfg.instruction ?? 'Decide the early check-in request using the policy.',
      decisions: DECISIONS,
      ...(cfg.outputSchema ? { outputSchema: cfg.outputSchema } : {}),
    },
    'Apply early check-in policy',
  );

const context = () =>
  stepContext({
    data: { guestName: 'Amelia Hart', requestedTime: '11:00', reservationId: 'AA-24811' },
    steps: { 'Look up reservation': { unit: '4B', guestName: 'Amelia Hart' } },
  });

const deps = (overrides: Partial<StepDeps> = {}): StepDeps => ({ ...stepDeps(), ...overrides });

describe('agent step handler (FR-44, D-125)', () => {
  it('completes with the decision, reason and text, and puts usage on the step', async () => {
    const w = world([
      jsonReply(
        {
          decision: 'approve_with_fee',
          reason: '[guestName] asked for 11:00; §2.1 sets a fee [1].',
        },
        { in: 1800, out: 160 },
      ),
    ]);
    const outcome = await w.handler.run(node(), context(), deps());
    expect(outcome).toMatchObject({
      kind: 'completed',
      output: {
        decision: 'approve_with_fee',
        reason: 'Amelia Hart asked for 11:00; §2.1 sets a fee [1].',
      },
      agentName: 'Operations',
      agent: {
        agentId: AGENT,
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        temperature: 0.2,
        retrievedChunkIds: [CHUNK],
        retrieved: [{ id: CHUNK, sourceId: KS, title: 'Check-in policy §2.1', score: 0.92 }],
        tokensIn: 1800,
        tokensOut: 160,
        calls: 1,
        piiMasked: 1,
      },
    });
    if (outcome.kind !== 'completed') throw new Error('expected completed');
    expect(outcome.agent?.promptHash).toMatch(/^[0-9a-f]{64}$/);
    expect(outcome.logs?.map((l) => l.msg)).toContain(AGENT_STEP_COPY.decided('approve_with_fee'));
    expect(JSON.stringify(outcome.logs)).not.toContain('Amelia');
  });

  it('records the agent version the step ran with (D-261)', async () => {
    const reply = () => jsonReply({ decision: 'approve_free', reason: 'Ready [1].' });
    const versioned = world([reply()], setup({ agent: agent({ version: 4 }) }));
    const outcome = await versioned.handler.run(node(), context(), deps());
    expect(outcome).toMatchObject({ kind: 'completed', agent: { agentVersion: 4 } });
    // Before versions began there is none to record.
    const unversioned = await world([reply()]).handler.run(node(), context(), deps());
    if (unversioned.kind !== 'completed') throw new Error('expected completed');
    expect(unversioned.agent).not.toHaveProperty('agentVersion');
  });

  it('sends the response schema, the masked prompt and no tools', async () => {
    const w = world([jsonReply({ decision: 'approve_free', reason: 'Ready [1].' })]);
    await w.handler.run(node(), context(), deps());
    const [request] = w.requests;
    expect(request?.tools).toBeUndefined();
    expect(request?.responseSchema).toMatchObject({
      properties: { decision: { enum: DECISIONS } },
    });
    expect(request?.temperature).toBe(0.2);
    expect(request?.maxTokens).toBe(800);
    expect(JSON.stringify(request?.messages) + request?.system).not.toContain('Amelia');
    expect(w.queries[0]).toMatchObject({ sourceIds: [KS], topK: 4 });
    expect(w.queries[0]?.query).toContain('early check-in');
  });

  it('fails the attempt, retryably and with its usage, when the answer is not valid', async () => {
    const w = world([textReply('I would approve this one.', { in: 900, out: 20 })]);
    const outcome = await w.handler.run(node(), context(), deps());
    expect(outcome).toMatchObject({
      kind: 'failed',
      retryable: true,
      error: AGENT_STEP_OUTPUT_COPY.notJson,
      agent: { tokensIn: 900, tokensOut: 20, calls: 1 },
    });
  });

  it('fails a decision the node does not allow', async () => {
    const w = world([jsonReply({ decision: 'upgrade', reason: 'Nice guest.' })]);
    const outcome = await w.handler.run(node(), context(), deps());
    expect(outcome).toMatchObject({
      kind: 'failed',
      retryable: true,
      error: AGENT_STEP_OUTPUT_COPY.decision(DECISIONS),
    });
  });

  it('requires the extra fields of the output schema', async () => {
    const outputSchema = {
      type: 'object',
      properties: { contractor: { type: 'string' }, eta: { type: 'string' } },
      required: ['contractor', 'eta'],
    };
    const w = world([
      jsonReply({ decision: 'approve_free', reason: 'ok', contractor: 'HomeFix London' }),
      jsonReply({
        decision: 'approve_free',
        reason: 'ok',
        contractor: 'HomeFix London',
        eta: 'today by 14:00',
      }),
    ]);
    const first = await w.handler.run(node({ outputSchema }), context(), deps());
    expect(first).toMatchObject({
      kind: 'failed',
      error: AGENT_STEP_OUTPUT_COPY.mismatch('eta is missing'),
    });
    const second = await w.handler.run(node({ outputSchema }), context(), deps());
    expect(second).toMatchObject({
      kind: 'completed',
      output: { decision: 'approve_free', contractor: 'HomeFix London', eta: 'today by 14:00' },
    });
  });

  it('fails without calling the model when the output schema cannot be answered', async () => {
    const w = world([]);
    const outcome = await w.handler.run(
      node({ outputSchema: { type: 'object', properties: { reason: { type: 'number' } } } }),
      context(),
      deps(),
    );
    expect(outcome).toMatchObject({ kind: 'failed', retryable: false });
    expect(w.providers.calls).toHaveLength(0);
  });

  it('retries while the agent is paused, and fails for good when it was deleted (D-25)', async () => {
    const paused = world([], setup({ agent: agent({ status: 'paused' }) }));
    expect(await paused.handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: true,
      error: 'Agent Operations is paused',
    });
    const deleted = world([], setup({ agent: null }));
    expect(await deleted.handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: AGENT_STEP_COPY.missing,
    });
    expect(paused.providers.calls).toHaveLength(0);
  });

  it('fails for good when the agent is a Jev, without calling a model (D-256)', async () => {
    const w = world([], setup({ agent: agent({ name: 'Front desk rules', kind: 'jev' }) }));
    expect(await w.handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: AGENT_STEP_COPY.rulesBased('Front desk rules'),
    });
    expect(w.providers.calls).toHaveLength(0);
  });

  it('does not call the model once the agent reached its daily budget', async () => {
    const w = world([], setup({ spentMicroPence: 1000 * 1_000_000 }));
    expect(await w.handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: 'Daily budget reached for Operations',
    });
    expect(w.providers.calls).toHaveLength(0);
  });

  it('retries an outage, and uses the fallback model on the last attempt (FR-48)', async () => {
    const fallbackModel = { provider: 'openai' as const, model: 'gpt-5.5' };
    const early = world([failingReply('anthropic', 'overloaded')], setup({ fallbackModel }));
    expect(await early.handler.run(node(), context(), deps({ lastAttempt: false }))).toMatchObject({
      kind: 'failed',
      retryable: true,
    });
    expect(early.providers.calls).toHaveLength(1);

    const last = world(
      [
        failingReply('anthropic', 'overloaded'),
        jsonReply({ decision: 'needs_review', reason: 'x' }),
      ],
      setup({ fallbackModel }),
    );
    const outcome = await last.handler.run(node(), context(), deps({ lastAttempt: true }));
    expect(outcome).toMatchObject({
      kind: 'completed',
      agent: {
        provider: 'openai',
        model: 'gpt-5.5',
        fallbackFrom: { provider: 'anthropic', model: 'claude-sonnet-5-5' },
      },
    });
    expect(last.providers.calls.map((c) => c.kind === 'complete' && c.provider)).toEqual([
      'anthropic',
      'openai',
    ]);
  });

  it('fails for good on a refused key and when the provider is not connected', async () => {
    const refused = world([failingReply('anthropic', 'auth', { retryable: false })]);
    expect(await refused.handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: false,
    });
    const providers = scriptedProviders([]);
    const handler = createAgentStepHandler({
      load: async () => setup(),
      keys: { resolve: async () => null },
      adapters: (provider) => providers.adapters[provider],
      fakeProviders: false,
    });
    expect(await handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: false,
      error: 'Anthropic is not connected. Connect it in Settings > Model providers.',
    });
  });

  it('decides without knowledge when retrieval fails', async () => {
    const providers = scriptedProviders([jsonReply({ decision: 'needs_review', reason: 'x' })]);
    const handler = createAgentStepHandler({
      load: async () => setup(),
      keys,
      adapters: (provider) => providers.adapters[provider],
      fakeProviders: false,
      retriever: async () => {
        throw new Error('embedding down');
      },
    });
    const outcome = await handler.run(node(), context(), deps());
    expect(outcome).toMatchObject({ kind: 'completed', agent: { retrievedChunkIds: [] } });
    expect(outcome.logs?.map((l) => l.msg)).toContain(AGENT_STEP_COPY.retrievalFailed);
  });

  it('retries when the setup cannot be read', async () => {
    const handler = createAgentStepHandler({
      load: async () => {
        throw new Error('db down');
      },
      keys,
      adapters: () => {
        throw new Error('not called');
      },
      fakeProviders: false,
    });
    expect(await handler.run(node(), context(), deps())).toMatchObject({
      kind: 'failed',
      retryable: true,
      error: AGENT_STEP_COPY.loadFailed,
    });
  });
});
