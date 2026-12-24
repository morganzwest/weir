// Agent step (SPEC FR-44, FR-45, FR-48, §6.3 agent `{ agentId, instruction, decisions,
// outputSchema? }`, §6.4 `agent`, D-22, D-25, D-122, D-123, D-125): the agent turn's runtime used
// as a flow step. It loads the agent, the workspace policy and today's spend (read only), retrieves
// the agent's knowledge for the instruction, reads live records, builds the masked prompt with
// the earlier steps' results and calls the model with the step's response schema (the
// organisation's fallback model on the last attempt after an outage). The answer must be one of
// the node's decisions with a reason, optional text and the output schema's extra fields; it is
// unmasked inside the tenant and checked before the advancer checkpoints it. An answer that does
// not match is a failed attempt: retried with backoff, and its spend still counted.
//
// Output (`steps["<name>"]`): `{ decision, reason, text?, ...extras }`. Usage, cost, the model,
// the prompt hash and the retrieved chunks go on the step's `agent` record, never in the output.
// Logs carry counts, IDs and the decision code: never prompts, completions or event values.

import { createHash } from 'node:crypto';
import type { AgentId, TenantCtx, WorkspaceId } from '@weir/db';
import {
  applyReplyStyle,
  inboundMessageOf,
  PROVIDER_LABELS,
  type ProviderId,
  type StepAgent,
  type StepRetrievedChunk,
} from '@weir/schemas';
import { createPiiMasker, type PiiMasker } from '../agent/pii-mask';
import { todayLine } from '../agent/prompt';
import {
  callModel,
  isRetryableModelError,
  type ModelCallResult,
  modelFailureReason,
  readLiveRecords,
} from '../agent/runtime';
import {
  AGENT_STEP_RESERVED_FIELDS,
  answerOf,
  checkAgentStepOutput,
  composeAgentStepSchemas,
} from '../agent/step-output';
import { buildStepPrompt } from '../agent/step-prompt';
import type { AgentStepDeps, AgentStepSetup } from '../agent/step-setup';
import { isProvider } from '../agent/turn-store';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

/** Retrieval, live records and one model call (two with the fallback model). */
const AGENT_STEP_TIMEOUT_MS = 120_000;

/** Chunks an agent step reads (the turn's top 4, D-123). */
const AGENT_STEP_TOP_K = 4;

/** Step copy (British English). Errors become the step's error and the run's. */
export const AGENT_STEP_COPY = {
  missing: 'The agent of this step was deleted. Choose another agent in the flow.',
  /** D-256: refused by validation too; a published flow that names one fails the step. */
  rulesBased: (name: string) =>
    `${name} is a decision agent. Decision agents cannot be used in flow agent steps. Choose an agent with a model.`,
  paused: (name: string) => `Agent ${name} is paused`,
  overBudget: (name: string) => `Daily budget reached for ${name}`,
  unsupported: 'The agent names a model provider Weir does not support.',
  loadFailed: "The agent's settings could not be read. The step will try again.",
  retrieved: (chunks: number) =>
    `Retrieved ${chunks} ${chunks === 1 ? 'chunk' : 'chunks'} from the agent's knowledge`,
  retrievalFailed: "The agent's knowledge could not be searched, so it decided without it.",
  live: (records: number) => `Read ${records} live ${records === 1 ? 'record' : 'records'}`,
  asked: (provider: ProviderId, model: string) => `Asked ${PROVIDER_LABELS[provider]} ${model}`,
  fallback: (provider: ProviderId, model: string) =>
    `The agent's model did not answer, so the fallback model ${PROVIDER_LABELS[provider]} ${model} answered`,
  masked: (n: number) => `Masked ${n} personal ${n === 1 ? 'value' : 'values'} before the call`,
  decided: (decision: string) => `Decided ${decision}`,
  /** D-26: checked by the advancer before each agent attempt. */
  tokenBudget: (budget: number) =>
    `Run token budget of ${budget.toLocaleString('en-GB')} tokens reached`,
} as const;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** The base fields first, then the extras in the order the model wrote them. */
function ordered(output: Record<string, unknown>): Record<string, unknown> {
  const { decision, reason, text, ...extras } = output;
  return { decision, reason, ...(text !== undefined ? { text } : {}), ...extras };
}

/** The agent step handler over `deps` (CONVENTIONS §7: reads only, no database writes). */
export function createAgentStepHandler(deps: AgentStepDeps): StepHandlerEntry<'agent'> {
  return {
    timeoutMs: () => AGENT_STEP_TIMEOUT_MS,
    async run(node, context, stepDeps): Promise<StepOutcome> {
      const { cfg } = node;
      const composed = composeAgentStepSchemas(cfg);
      const extraFields = composed.ok
        ? Object.keys(composed.schemas.response.properties as Record<string, unknown>).filter(
            (name) => !(AGENT_STEP_RESERVED_FIELDS as readonly string[]).includes(name),
          )
        : [];
      const input = {
        agentId: cfg.agentId,
        instruction: cfg.instruction,
        decisions: cfg.decisions,
        ...(extraFields.length > 0 ? { outputFields: extraFields } : {}),
      };
      const logs: StepLogInput[] = [];
      const fail = (error: string, retryable: boolean, agent?: StepAgent): StepOutcome => ({
        kind: 'failed',
        error,
        retryable,
        input,
        logs,
        ...(agent ? { agent } : {}),
      });

      if (!composed.ok) return fail(composed.error, false);
      const { schemas } = composed;

      const { orgId, workspaceId } = context.run;
      let setup: AgentStepSetup;
      try {
        setup = await deps.load({
          orgId,
          workspaceId,
          agentId: cfg.agentId as AgentId,
          now: stepDeps.clock.now(),
        });
      } catch (error) {
        stepDeps.logger?.error(
          { err: error, runId: context.run.id, nodeId: node.id },
          'agent step setup failed',
        );
        return fail(AGENT_STEP_COPY.loadFailed, true);
      }
      const { agent } = setup;
      if (!agent || agent.deleted) return fail(AGENT_STEP_COPY.missing, false);
      if (agent.kind === 'jev') return fail(AGENT_STEP_COPY.rulesBased(agent.name), false);
      // D-25: a paused agent fails the attempt, which retries until it is active again.
      if (agent.status !== 'active') return fail(AGENT_STEP_COPY.paused(agent.name), true);
      // FR-22 #4 applied to steps (D-125): spend resets at midnight, so retrying soon cannot help.
      if (setup.spentMicroPence >= agent.dailyBudgetPence * 1_000_000) {
        return fail(AGENT_STEP_COPY.overBudget(agent.name), false);
      }
      if (!isProvider(agent.provider)) return fail(AGENT_STEP_COPY.unsupported, false);
      const primary = { provider: agent.provider, model: agent.model };

      const { event } = context;
      const masker = createPiiMasker({
        enabled: setup.redactPii,
        fields: setup.piiFields,
        data: { event: event.data, steps: context.steps },
        detect: setup.piiDetect === true,
      });
      const tenant: TenantCtx = {
        orgId,
        workspaceIds: [workspaceId],
        actor: { kind: 'agent', id: agent.id, label: agent.name },
      };

      const chunks = await retrieve(setup, cfg.instruction, event.data, masker, {
        tenant,
        workspaceId,
        signal: stepDeps.signal,
        deps,
        logs,
        logFields: { runId: context.run.id, nodeId: node.id },
        ...(stepDeps.logger ? { logger: stepDeps.logger } : {}),
      });
      const live = await readLiveRecords(
        setup.sources,
        event,
        {
          orgId,
          workspaceId,
          keyPrefix: stepDeps.idempotencyKey,
          test: context.run.test,
          signal: stepDeps.signal,
          logFields: { runId: context.run.id, nodeId: node.id },
        },
        {
          clock: stepDeps.clock,
          ...(deps.connectors ? { connectors: deps.connectors } : {}),
          ...(stepDeps.logger ? { logger: stepDeps.logger } : {}),
        },
      );
      if (live.length > 0) logs.push({ level: 'info', msg: AGENT_STEP_COPY.live(live.length) });

      const prompt = buildStepPrompt({
        // D-222: the step's changes to the agent's reply style.
        agent: { ...agent, replyStyle: applyReplyStyle(agent.replyStyle, cfg.replyStyle) },
        flowName: context.run.flowName,
        step: {
          name: node.name,
          instruction: cfg.instruction,
          decisions: cfg.decisions,
          extraFields,
        },
        event,
        steps: context.steps,
        chunks,
        live,
        masker,
        today: todayLine(stepDeps.clock.now(), setup.timeZone ?? 'Europe/London'),
      });
      const promptHash = sha256(
        JSON.stringify({
          system: prompt.system,
          messages: prompt.messages,
          schema: schemas.response,
        }),
      );
      if (masker.maskedCount > 0) {
        logs.push({ level: 'info', msg: AGENT_STEP_COPY.masked(masker.maskedCount) });
      }

      const request = {
        system: prompt.system,
        messages: prompt.messages,
        responseSchema: schemas.response,
        temperature: agent.temperature,
        maxTokens: agent.maxTokens,
        signal: stepDeps.signal,
      };
      let result: ModelCallResult;
      let used = primary;
      let fallbackFrom: { provider: ProviderId; model: string } | undefined;
      try {
        result = await callModel(primary, request, orgId, deps);
      } catch (error) {
        const retryable = isRetryableModelError(error);
        const backup = setup.fallbackModel;
        const canFallBack =
          retryable &&
          stepDeps.lastAttempt === true &&
          backup !== null &&
          (backup.provider !== primary.provider || backup.model !== primary.model);
        if (!canFallBack || !backup) return fail(modelFailureReason(error), retryable);
        try {
          used = backup;
          fallbackFrom = primary;
          result = await callModel(backup, request, orgId, deps);
        } catch (fallbackError) {
          return fail(modelFailureReason(fallbackError), isRetryableModelError(fallbackError));
        }
      }
      logs.push({ level: 'info', msg: AGENT_STEP_COPY.asked(used.provider, used.model) });
      if (fallbackFrom) {
        logs.push({ level: 'warn', msg: AGENT_STEP_COPY.fallback(used.provider, used.model) });
      }

      const retrieved: StepRetrievedChunk[] = chunks.map((c) => ({
        id: c.id,
        sourceId: c.sourceId,
        title: c.title.slice(0, 500),
        score: Math.min(1, Math.max(0, c.score)),
      }));
      const usage: StepAgent = {
        agentId: agent.id,
        // D-261: the agent version the step ran with.
        ...(typeof agent.version === 'number' ? { agentVersion: agent.version } : {}),
        provider: used.provider,
        model: used.model,
        temperature: agent.temperature,
        promptHash,
        retrievedChunkIds: retrieved.map((c) => c.id),
        tokensIn: Math.max(0, Math.round(result.usage.in)),
        tokensOut: Math.max(0, Math.round(result.usage.out)),
        costMicroPence: result.costMicroPence,
        ...(result.costUnknown ? { costUnknown: true } : {}),
        retrieved,
        calls: 1,
        ...(fallbackFrom ? { fallbackFrom } : {}),
        piiMasked: masker.maskedCount,
      };

      const checked = checkAgentStepOutput(
        schemas,
        cfg.decisions,
        masker.unmaskValue(answerOf(result)),
      );
      if (!checked.ok) return { ...fail(checked.error, true, usage), agentName: agent.name };
      logs.push({ level: 'info', msg: AGENT_STEP_COPY.decided(checked.output.decision) });
      return {
        kind: 'completed',
        output: ordered(checked.output),
        input,
        logs,
        agent: usage,
        agentName: agent.name,
      };
    },
  };
}

interface RetrieveContext {
  tenant: TenantCtx;
  workspaceId: WorkspaceId;
  signal: AbortSignal;
  deps: AgentStepDeps;
  logs: StepLogInput[];
  logFields: Record<string, string>;
  logger?: { warn(fields: object, message: string): void };
}

/** The agent's non-live sources searched with the masked instruction and message (best effort). */
async function retrieve(
  setup: AgentStepSetup,
  instruction: string,
  data: Record<string, unknown>,
  masker: PiiMasker,
  ctx: RetrieveContext,
) {
  const sourceIds = setup.sources.filter((s) => s.kind !== 'live').map((s) => s.id);
  if (!ctx.deps.retriever || sourceIds.length === 0) return [];
  const message = inboundMessageOf(data);
  try {
    const result = await ctx.deps.retriever({
      tenant: ctx.tenant,
      workspaceId: ctx.workspaceId,
      sourceIds,
      query: masker.mask([instruction, message].filter(Boolean).join('\n')),
      topK: AGENT_STEP_TOP_K,
      signal: ctx.signal,
    });
    ctx.logs.push({ level: 'info', msg: AGENT_STEP_COPY.retrieved(result.chunks.length) });
    return result.chunks;
  } catch (error) {
    ctx.logs.push({ level: 'warn', msg: AGENT_STEP_COPY.retrievalFailed });
    ctx.logger?.warn(
      { ...ctx.logFields, code: error instanceof Error ? error.name : 'unknown' },
      'agent step retrieval failed',
    );
    return [];
  }
}
