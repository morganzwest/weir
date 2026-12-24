// Knowledge step (SPEC §6.3 knowledge `{ sourceIds, query, topK }`, FR-52, FR-61, D-122): renders
// the query template and retrieves the top K chunks from the step's sources (hybrid, ACL
// filtered, in the run's workspace only). Read only: no database writes and no side effects.
//
// Output (the checkpoint later steps read as `steps["<name>"]`): `{ chunks: [{ id, sourceId,
// sourceName, documentTitle, title, text, score }], mode, sourceIds }`. Logs say how many chunks
// came from how many sources, never the query or chunk text. A step with no sources, or whose
// query is empty after filling in the values, completes with no chunks and a warning (the editor
// already warns about no sources, FR-64); a model provider failure is retried.

import { isModelProviderError } from '@weir/providers';
import { renderTemplateText, type TemplateWarning } from '@weir/schemas';
import type { KnowledgeRetriever } from '../knowledge-retrieval';
import { ProviderKeyError } from '../provider-keys';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

/** One retrieval; the embedding call is the slow part. */
const KNOWLEDGE_TIMEOUT_MS = 30_000;

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** Step copy (British English; counts and modes, never the query or chunk text). */
export const KNOWLEDGE_STEP_COPY = {
  noSources: 'No knowledge sources are chosen for this step, so nothing was retrieved.',
  emptyQuery: 'The query is empty after filling in the values, so nothing was retrieved.',
  noneInScope: 'The chosen sources have no indexed chunks.',
  retrieved: (chunks: number, sources: number) =>
    `Retrieved ${chunks} ${chunks === 1 ? 'chunk' : 'chunks'} from ${sources} ${sources === 1 ? 'source' : 'sources'}.`,
  missingSources: (n: number) =>
    `${n} of the chosen sources ${n === 1 ? 'was' : 'were'} removed or ${n === 1 ? 'is' : 'are'} not in this workspace.`,
  keywordOnly: (models: string) =>
    `Matched by words only for chunks embedded with ${models}: that provider is not connected.`,
  unavailable: 'The embedding provider did not answer. The step will try again.',
} as const;

export interface KnowledgeHandlerDeps {
  retrieve: KnowledgeRetriever;
}

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

/** The knowledge step handler over `deps.retrieve` (CONVENTIONS §7: no database writes). */
export function createKnowledgeHandler(deps: KnowledgeHandlerDeps): StepHandlerEntry<'knowledge'> {
  return {
    timeoutMs: () => KNOWLEDGE_TIMEOUT_MS,
    async run(node, context, stepDeps): Promise<StepOutcome> {
      const { cfg } = node;
      const query = renderTemplateText(cfg.query, context.template);
      const text = query.value.trim();
      const input = { sourceIds: cfg.sourceIds, query: text, topK: cfg.topK };
      const logs = warningLogs(query.warnings);
      const nothing = (msg: string): StepOutcome => ({
        kind: 'completed',
        output: { chunks: [], mode: 'none', sourceIds: [] },
        input,
        logs: [...logs, { level: 'warn', msg }],
      });
      if (cfg.sourceIds.length === 0) return nothing(KNOWLEDGE_STEP_COPY.noSources);
      if (text === '') return nothing(KNOWLEDGE_STEP_COPY.emptyQuery);

      const { orgId, workspaceId } = context.run;
      let result: Awaited<ReturnType<KnowledgeRetriever>>;
      try {
        result = await deps.retrieve({
          tenant: { orgId, workspaceIds: [workspaceId], actor: ENGINE_ACTOR },
          workspaceId,
          sourceIds: cfg.sourceIds,
          query: text,
          topK: cfg.topK,
          signal: stepDeps.signal,
        });
      } catch (error) {
        if (isModelProviderError(error)) {
          return { kind: 'failed', error: error.message, retryable: error.retryable, input, logs };
        }
        if (error instanceof ProviderKeyError) {
          return { kind: 'failed', error: error.message, retryable: error.retryable, input, logs };
        }
        stepDeps.logger?.error(
          { err: error, runId: context.run.id, nodeId: node.id },
          'knowledge retrieval failed',
        );
        return {
          kind: 'failed',
          error: KNOWLEDGE_STEP_COPY.unavailable,
          retryable: true,
          input,
          logs,
        };
      }

      const missing = cfg.sourceIds.length - result.sourceIds.length;
      if (missing > 0)
        logs.push({ level: 'warn', msg: KNOWLEDGE_STEP_COPY.missingSources(missing) });
      if (result.keywordOnlyModels.length > 0) {
        logs.push({
          level: 'warn',
          msg: KNOWLEDGE_STEP_COPY.keywordOnly(result.keywordOnlyModels.join(', ')),
        });
      }
      if (result.mode === 'none')
        logs.push({ level: 'warn', msg: KNOWLEDGE_STEP_COPY.noneInScope });
      const sources = new Set(result.chunks.map((c) => c.sourceId)).size;
      logs.push({
        level: 'info',
        msg: KNOWLEDGE_STEP_COPY.retrieved(result.chunks.length, sources),
      });
      return {
        kind: 'completed',
        output: {
          chunks: result.chunks.map((c) => ({
            id: c.id,
            sourceId: c.sourceId,
            sourceName: c.sourceName,
            documentTitle: c.documentTitle,
            title: c.title,
            text: c.text,
            score: c.score,
          })),
          mode: result.mode,
          sourceIds: result.sourceIds,
        },
        input,
        logs,
      };
    },
  };
}
