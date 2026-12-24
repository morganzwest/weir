import { ModelProviderError } from '@weir/providers';
import type { RetrievalResult } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import type { KnowledgeRetriever } from '../knowledge-retrieval';
import { ProviderKeyError } from '../provider-keys';
import { STEP_IDS, stepContext, stepDeps, stepNode } from '../test/step-fixtures';
import { createHandlerRegistry } from './index';
import { createKnowledgeHandler, KNOWLEDGE_STEP_COPY } from './knowledge';

const KS_CHECKIN = 'ks_01h455vb4pex5vsknk084sn02a';
const KS_RULES = 'ks_01h455vb4pex5vsknk084sn02b';
const CHUNK = 'chk_01h455vb4pex5vsknk084sn02c';

const chunk = {
  id: CHUNK,
  sourceId: KS_CHECKIN,
  sourceName: 'Check-in policy',
  documentId: 'kdoc_01h455vb4pex5vsknk084sn02d',
  documentTitle: 'Check-in policy',
  title: 'Check-in policy §2.1',
  text: 'Standard check-in is from 15:00.',
  score: 1,
  vectorRank: 1,
  textRank: 1,
};

function fakeRetriever(
  answer: (input: Parameters<KnowledgeRetriever>[0]) => Promise<RetrievalResult>,
) {
  const calls: Parameters<KnowledgeRetriever>[0][] = [];
  const retrieve: KnowledgeRetriever = async (input) => {
    calls.push(input);
    return answer(input);
  };
  return { retrieve, calls };
}

const node = (cfg: Partial<{ sourceIds: string[]; query: string; topK: number }> = {}) =>
  stepNode(
    'knowledge',
    {
      sourceIds: [KS_CHECKIN, KS_RULES],
      query: 'Early check-in at {{ event.data.arrival }}',
      topK: 3,
      ...cfg,
    },
    'Look up policy',
  );

describe('knowledge step handler (SPEC §6.3 knowledge, FR-52, D-122)', () => {
  it('retrieves from the step sources in the run workspace with the rendered query', async () => {
    const { retrieve, calls } = fakeRetriever(async () => ({
      chunks: [chunk],
      sourceIds: [KS_CHECKIN, KS_RULES],
      mode: 'hybrid',
      keywordOnlyModels: [],
    }));
    const deps = stepDeps();
    const outcome = await createKnowledgeHandler({ retrieve }).run(
      node(),
      stepContext({ data: { arrival: '10:00' } }),
      deps,
    );
    expect(calls).toEqual([
      {
        tenant: {
          orgId: STEP_IDS.org,
          workspaceIds: [STEP_IDS.ws],
          actor: { kind: 'system', id: 'engine', label: 'Engine' },
        },
        workspaceId: STEP_IDS.ws,
        sourceIds: [KS_CHECKIN, KS_RULES],
        query: 'Early check-in at 10:00',
        topK: 3,
        signal: deps.signal,
      },
    ]);
    expect(outcome).toEqual({
      kind: 'completed',
      input: { sourceIds: [KS_CHECKIN, KS_RULES], query: 'Early check-in at 10:00', topK: 3 },
      output: {
        chunks: [
          {
            id: CHUNK,
            sourceId: KS_CHECKIN,
            sourceName: 'Check-in policy',
            documentTitle: 'Check-in policy',
            title: 'Check-in policy §2.1',
            text: 'Standard check-in is from 15:00.',
            score: 1,
          },
        ],
        mode: 'hybrid',
        sourceIds: [KS_CHECKIN, KS_RULES],
      },
      logs: [{ level: 'info', msg: 'Retrieved 1 chunk from 1 source.' }],
    });
    // Logs never carry the query or chunk text.
    expect(JSON.stringify(outcome.logs)).not.toContain('10:00');
  });

  it('completes with no chunks and a warning when there are no sources or no query', async () => {
    const { retrieve, calls } = fakeRetriever(async () => {
      throw new Error('not called');
    });
    const handler = createKnowledgeHandler({ retrieve });
    const noSources = await handler.run(
      node({ sourceIds: [], query: 'early check-in' }),
      stepContext(),
      stepDeps(),
    );
    expect(noSources).toMatchObject({
      kind: 'completed',
      output: { chunks: [], mode: 'none', sourceIds: [] },
      logs: [{ level: 'warn', msg: KNOWLEDGE_STEP_COPY.noSources }],
    });
    const emptyQuery = await handler.run(
      node({ query: '{{ event.data.missing }}' }),
      stepContext(),
      stepDeps(),
    );
    expect(emptyQuery).toMatchObject({ kind: 'completed', output: { chunks: [] } });
    expect(emptyQuery.logs?.at(-1)).toEqual({ level: 'warn', msg: KNOWLEDGE_STEP_COPY.emptyQuery });
    expect(calls).toHaveLength(0);
  });

  it('warns about removed sources, keyword-only models and an empty index', async () => {
    const { retrieve } = fakeRetriever(async () => ({
      chunks: [],
      sourceIds: [KS_CHECKIN],
      mode: 'none',
      keywordOnlyModels: ['mistral/mistral-embed'],
    }));
    const outcome = await createKnowledgeHandler({ retrieve }).run(
      node({ query: 'parking' }),
      stepContext(),
      stepDeps(),
    );
    expect(outcome.kind).toBe('completed');
    expect(outcome.logs).toEqual([
      { level: 'warn', msg: KNOWLEDGE_STEP_COPY.missingSources(1) },
      { level: 'warn', msg: KNOWLEDGE_STEP_COPY.keywordOnly('mistral/mistral-embed') },
      { level: 'warn', msg: KNOWLEDGE_STEP_COPY.noneInScope },
      { level: 'info', msg: 'Retrieved 0 chunks from 0 sources.' },
    ]);
  });

  it('maps provider and key errors to failures, retryable as they say', async () => {
    const cases: [unknown, boolean][] = [
      [new ModelProviderError('openai', 'overloaded', { operation: 'embed' }), true],
      [new ModelProviderError('openai', 'auth', { operation: 'embed' }), false],
      [new ProviderKeyError("Provider keys can't be read right now.", { retryable: true }), true],
      [new Error('connection reset'), true],
    ];
    for (const [error, retryable] of cases) {
      const { retrieve } = fakeRetriever(async () => {
        throw error;
      });
      const outcome = await createKnowledgeHandler({ retrieve }).run(
        node({ query: 'parking' }),
        stepContext(),
        stepDeps(),
      );
      expect(outcome).toMatchObject({ kind: 'failed', retryable });
      if (outcome.kind === 'failed' && !(error instanceof ModelProviderError)) {
        expect(outcome.error).not.toContain('connection reset');
      }
    }
  });

  it('is registered in createHandlerRegistry with the retriever it is given', async () => {
    const { retrieve, calls } = fakeRetriever(async () => ({
      chunks: [],
      sourceIds: [],
      mode: 'none',
      keywordOnlyModels: [],
    }));
    const registry = createHandlerRegistry({}, { knowledge: { retrieve } });
    expect(registry.knowledge).toBeDefined();
    await registry.knowledge?.run(node({ query: 'x' }), stepContext(), stepDeps());
    expect(calls).toHaveLength(1);
    expect(registry.knowledge?.timeoutMs?.(node())).toBe(30_000);
  });
});
