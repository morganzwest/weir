// Directed calls (D-244, D-245, D-248): a Run flow or For each step publishes an event with
// `meta.call` as its flow. The router then starts exactly the called flow's live version as a child
// of the calling run, inside the publish transaction, and nothing else: no flows by name, no agent
// turns, no waiting runs. It refuses (and says why in `routed.call`) when the caller is not the
// run it claims to be, the flow cannot be called, it is already running higher up the chain
// (recursion), the chain is deeper than the workspace's hop limit, or the input does not fit the
// flow's "Called by a flow" fields. The event itself stays accepted, like an event no flow wanted.

import {
  type CorrelationId,
  type EventId,
  type FlowId,
  type JobQueue,
  newId,
  type RunId,
  type StepId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
} from '@weir/db';
import {
  CALL_COPY,
  CALLABLE_TRIGGER_KINDS,
  type CallRefusal,
  type CallRouteResult,
  contractJsonSchema,
  type EventCall,
  type FlowDefinition,
  isActiveRunStatus,
  QUEUE_NAMES,
  triggerNodeOf,
  type WeirEvent,
} from '@weir/schemas';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { contractSchemaHash, validateContractData } from '../contracts/validator';
import { getPolicy } from '../store';

const { flows, flowTriggers, flowVersions, runs } = schema;

/** Most ancestors the recursion check walks; deeper chains are refused by the hop limit anyway. */
const MAX_CHAIN = 64;

const refused = (reason: CallRefusal, message: string): CallRouteResult => ({
  status: 'refused',
  reason,
  message,
});

/** The calling run and the flows of every run above it, nearest first, with status (D-248). */
async function callerChain(
  tx: Tx,
  workspaceId: WorkspaceId,
  parentRunId: RunId,
): Promise<{ flowId: FlowId; workspaceId: WorkspaceId; status: string }[]> {
  const result = await tx.execute<{
    flow_id: FlowId;
    workspace_id: WorkspaceId;
    status: string;
  }>(sql`
    with recursive chain (id, flow_id, workspace_id, status, parent_run_id, depth) as (
      select id, flow_id, workspace_id, status, parent_run_id, 1
        from runs where id = ${parentRunId} and workspace_id = ${workspaceId}
      union all
      select r.id, r.flow_id, r.workspace_id, r.status, r.parent_run_id, c.depth + 1
        from runs r join chain c on r.id = c.parent_run_id
       where c.depth < ${MAX_CHAIN}
    )
    select flow_id, workspace_id, status from chain order by depth`);
  return result.rows.map((row) => ({
    flowId: row.flow_id,
    workspaceId: row.workspace_id,
    status: row.status,
  }));
}

/** The called flow with its live version and routing row, when it exists in the workspace. */
async function calledFlow(tx: Tx, workspaceId: WorkspaceId, flowId: FlowId) {
  const [row] = await tx
    .select({
      name: flows.name,
      status: flows.status,
      version: flows.currentVersion,
      kind: flowTriggers.kind,
      contractId: flowTriggers.contractId,
      definition: flowVersions.definition,
    })
    .from(flows)
    .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id))
    .leftJoin(
      flowVersions,
      and(eq(flowVersions.flowId, flows.id), eq(flowVersions.version, flows.currentVersion)),
    )
    .where(and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)));
  return row ?? null;
}

/** Field paths and messages of input that does not fit a flow trigger's fields (names only). */
function inputProblem(definition: FlowDefinition, data: Record<string, unknown>): string | null {
  const fields = definition.trigger.fields ?? [];
  const schemaOf = contractJsonSchema(definition.trigger.name, fields);
  const checked = validateContractData(contractSchemaHash(schemaOf), schemaOf, data);
  if (checked.ok) return null;
  return checked.issues
    .map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message))
    .join('; ');
}

export interface CallRouteInput {
  tx: Tx;
  tenant: TenantCtx;
  event: WeirEvent;
  call: EventCall;
  queue: JobQueue;
  /** The router's cached parse of a published definition (null when it does not parse). */
  definitionOf: (flowId: FlowId, version: number, raw: unknown) => FlowDefinition | null;
}

/**
 * Starts the flow a call names as a child of the calling run (D-244), or says why not. Runs in the
 * publish transaction, so the child run and its `run.start` job commit with the call event.
 */
export async function routeCall(input: CallRouteInput): Promise<CallRouteResult> {
  const { tx, tenant, event, call, queue } = input;
  const workspaceId = event.workspaceId as WorkspaceId;
  const parentRunId = call.parentRunId as RunId;
  const flowId = call.flowId as FlowId;

  // The caller is the run it names, in this workspace, publishing as its own flow.
  const chain = await callerChain(tx, workspaceId, parentRunId);
  const [caller] = chain;
  if (!caller || caller.flowId !== event.source.id) {
    return refused('parent_missing', CALL_COPY.refused.parentMissing);
  }
  // D-246: a run that already ended (cancelled or timed out while its step was still calling)
  // starts no more children: its end cancelled the ones it had, and nothing would cancel these.
  if (!isActiveRunStatus(caller.status)) {
    return refused('parent_ended', CALL_COPY.refused.parentEnded);
  }

  const target = await calledFlow(tx, workspaceId, flowId);
  if (!target) return refused('not_found', CALL_COPY.refused.notFound);
  const name = target.name;
  // D-248: no flow runs inside itself, directly or through a chain of calls.
  if (chain.some((link) => link.flowId === flowId)) {
    return refused('recursion', CALL_COPY.refused.recursion(name));
  }
  // D-248: the chain stops at the workspace's hop limit, loop detection or not.
  const { maxHops } = await getPolicy(tx, workspaceId);
  if (event.hop > maxHops)
    return refused('too_deep', CALL_COPY.refused.tooDeep(event.hop, maxHops));
  if (target.version === null || !target.kind || target.definition === null) {
    return refused('unpublished', CALL_COPY.refused.unpublished(name));
  }
  if (target.status !== 'active') return refused('paused', CALL_COPY.refused.paused(name));
  if (!(CALLABLE_TRIGGER_KINDS as readonly string[]).includes(target.kind)) {
    return refused('not_callable', CALL_COPY.refused.notCallable(name));
  }
  const definition = input.definitionOf(flowId, target.version, target.definition);
  const triggerNode = definition ? triggerNodeOf(definition) : undefined;
  if (!definition || !triggerNode) {
    return refused('invalid_definition', CALL_COPY.refused.invalidDefinition(name));
  }
  if (target.kind === 'contract') {
    // The gateway's Schema check validated the data against the contract the event names.
    if (!target.contractId || event.contractId !== target.contractId) {
      return refused(
        'invalid_input',
        CALL_COPY.refused.wrongContract(name, definition.trigger.name),
      );
    }
  } else {
    const problem = inputProblem(definition, event.data);
    if (problem) return refused('invalid_input', CALL_COPY.refused.invalidInput(name, problem));
  }

  const runId = newId('run');
  await tx.insert(runs).values({
    id: runId,
    orgId: tenant.orgId,
    workspaceId,
    flowId,
    flowVersion: target.version,
    snapshot: definition as unknown as Record<string, unknown>,
    eventId: event.id as EventId,
    correlationId: event.correlationId as CorrelationId,
    hop: event.hop,
    status: 'queued',
    cursor: triggerNode.id,
    test: event.test,
    // D-244: a call is deduplicated by its own key (runId:nodeId:attempt[:item]), not the
    // flow's business key, so a child always starts for the step that asked for it.
    idempotencyKey: null,
    parentRunId,
    parentStepId: call.parentStepId as StepId,
    parentAttempt: call.attempt,
    parentItem: call.item ?? null,
    parentWaits: call.wait,
    createdAt: event.ts,
    updatedAt: event.ts,
  });
  await queue.send(tx, QUEUE_NAMES.runStart, { runId }, { singletonKey: runId });
  return { status: 'started', runId };
}
