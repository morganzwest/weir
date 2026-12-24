// Hand-offs the engine raises (D-277, D-278), each inside the transaction that caused it, through
// @weir/gateway's raiseHandoff() (the router raises `conversation.handoff` events the same way):
//
// - a failed agent turn, when the agent hands off on failure (on by default): a provider failure
//   after the fallback model, a blocked contract call, a failed tool call or a daily budget stop.
//   The turn's fallback reply already told the guest, so no second line is sent;
// - a Hand off step: its handler only renders the reason and summary (golden rule 4) and the
//   advancer applies the request when it completes the step;
// - a failed run whose flow has "Hand off when a run fails" on.
//
// Test runs and test turns raise nothing (D-32).

import type { AgentId, TenantCtx, Tx, WorkspaceId } from '@weir/db';
import { raiseHandoff } from '@weir/gateway';
import {
  conversationIdOf,
  type FlowDefinition,
  flowDefinitionSchema,
  HANDOFF_COPY,
  HANDOFF_LIMITS,
  HANDOFF_POINTS,
  type HandoffPoint,
} from '@weir/schemas';
import type { TurnRow } from './agent/turn-store';
import { loadEvent, type RunRow } from './store';
import type { EngineDeps } from './types';

type FailureKind = keyof typeof HANDOFF_COPY.failureReasons;

/** Which failure a settled turn ended in, or null when it did not fail (D-277). */
export function turnFailureOf(
  turn: Pick<TurnRow, 'action' | 'reason' | 'contractName'>,
): FailureKind | null {
  switch (turn.action) {
    case 'failed':
      return 'failed';
    case 'blocked':
      return 'blocked';
    case 'over_budget':
      return 'overBudget';
    case 'called_contract':
      // A connector tool that failed (or whose answer could not be written) keeps a reason.
      return turn.reason ? 'toolFailed' : null;
    default:
      return null;
  }
}

/**
 * D-277: hands a failed turn's conversation to people, in the transaction that settles the turn
 * (so it happens once). Returns the hand-off ID, or null when nothing was raised.
 */
export async function handOffFailedTurn(
  tx: Tx,
  tenant: TenantCtx,
  input: {
    turn: TurnRow;
    agent: { id: string; name: string; handoffOnFailure: boolean };
    test: boolean;
    now: Date;
  },
  deps: Pick<EngineDeps, 'queue' | 'notifier'> = {},
): Promise<string | null> {
  const { turn, agent } = input;
  if (!agent.handoffOnFailure || input.test) return null;
  const failure = turnFailureOf(turn);
  if (!failure) return null;
  const result = await raiseHandoff(
    tx,
    tenant,
    {
      workspaceId: turn.workspaceId as WorkspaceId,
      trigger: 'failure',
      actor: { kind: 'agent', id: agent.id, label: agent.name },
      reason: HANDOFF_COPY.failureReasons[failure],
      summary: turn.contractName ? `Contract: ${turn.contractName}.` : '',
      conversationId: turn.conversationId,
      correlationId: turn.correlationId,
      eventId: turn.eventId,
      agentId: agent.id as AgentId,
      sourceKey: `turn:${turn.id}`,
      // The fallback reply was the guest's line.
      guestTold: turn.replyMessageId !== null,
      now: input.now,
    },
    deps,
  );
  return result.kind === 'skipped' ? null : result.id;
}

/** What a Hand off step asks for (its handler's output, D-278). */
export interface HandoffStepRequest {
  reason: string;
  summary: string;
  conversationId: string | null;
  points: HandoffPoint[] | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The request inside a Hand off step's output, or null when the output is not one. */
export function handoffStepRequestOf(output: unknown): HandoffStepRequest | null {
  if (!isRecord(output) || output.dryRun === true) return null;
  const { reason, summary, conversationId, points } = output;
  if (typeof reason !== 'string') return null;
  return {
    reason,
    summary: typeof summary === 'string' ? summary : '',
    conversationId: typeof conversationId === 'string' ? conversationId : null,
    points: Array.isArray(points) ? HANDOFF_POINTS.filter((point) => points.includes(point)) : null,
  };
}

/**
 * D-278: applies a completed Hand off step, in the transaction that completes it. Returns the
 * output to store: the step's own, with the hand-off's ID (and `already: true` when the
 * conversation was already handed off).
 */
export async function applyHandoffStep(
  tx: Tx,
  tenant: TenantCtx,
  input: { run: RunRow; stepId: string; output: unknown; now: Date },
  deps: Pick<EngineDeps, 'queue' | 'notifier'>,
): Promise<unknown> {
  const request = handoffStepRequestOf(input.output);
  if (!request || input.run.test) return input.output;
  const { run } = input;
  const result = await raiseHandoff(
    tx,
    tenant,
    {
      workspaceId: run.workspaceId,
      trigger: 'flow_step',
      actor: { kind: 'flow', id: run.flowId, label: run.flowName },
      reason: request.reason,
      summary: request.summary,
      conversationId: request.conversationId,
      correlationId: run.correlationId,
      eventId: run.eventId,
      runId: run.id,
      ...(request.points ? { points: request.points } : {}),
      sourceKey: `step:${input.stepId}`,
      now: input.now,
    },
    deps,
  );
  if (result.kind === 'skipped') return input.output;
  return {
    ...(input.output as Record<string, unknown>),
    handoffId: result.id,
    ...(result.kind === 'existing' ? { already: true } : {}),
  };
}

/** The flow's "Hand off when a run fails" switch, from the run's pinned definition. */
function handsOffOnFailure(run: Pick<RunRow, 'snapshot'>): boolean {
  const parsed = flowDefinitionSchema.safeParse(run.snapshot);
  const definition: FlowDefinition | null = parsed.success ? parsed.data : null;
  return definition?.settings.handoffOnFailure === true;
}

/**
 * D-278: hands a failed run (its trigger event's conversation, if any) to people, in the
 * transaction that finishes it, when its flow asks for that.
 */
export async function handOffFailedRun(
  tx: Tx,
  tenant: TenantCtx,
  input: { run: RunRow; error: string; now: Date },
  deps: Pick<EngineDeps, 'queue' | 'notifier'>,
): Promise<string | null> {
  const { run } = input;
  if (run.test || !handsOffOnFailure(run)) return null;
  const event = await loadEvent(tx, run.eventId);
  const result = await raiseHandoff(
    tx,
    tenant,
    {
      workspaceId: run.workspaceId,
      trigger: 'run_failed',
      actor: { kind: 'flow', id: run.flowId, label: run.flowName },
      reason: HANDOFF_COPY.runFailed(run.flowName, input.error).slice(0, HANDOFF_LIMITS.reasonMax),
      summary: '',
      conversationId: event ? conversationIdOf(event) : null,
      correlationId: run.correlationId,
      eventId: run.eventId,
      runId: run.id,
      sourceKey: `run:${run.id}`,
      now: input.now,
    },
    deps,
  );
  return result.kind === 'skipped' ? null : result.id;
}
