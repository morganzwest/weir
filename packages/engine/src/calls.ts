// What a Run flow or For each step reads before it runs (D-244, D-246): the called flow as it is
// now and the child runs the step started, read by the advancer in its plan transaction so the
// handler never touches the database (golden rule 4). The output of a completed child is the
// output of its last completed step.

import { type FlowId, type RunId, type StepId, schema, type Tx } from '@weir/db';
import {
  ACTIVE_RUN_STATUSES,
  type FlowStatus,
  type RunStatus,
  type TriggerKind,
} from '@weir/schemas';
import { and, asc, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { RunRow } from './store';
import type { CallContext, CallTarget, ChildRun } from './types';

const { flows, flowTriggers, runs, steps } = schema;

/** Node types whose handler starts child runs (D-244). */
export const CALL_NODE_TYPES: ReadonlySet<string> = new Set(['subflow', 'foreach']);

async function loadTarget(tx: Tx, run: RunRow, flowId: string): Promise<CallTarget | null> {
  if (!flowId.startsWith('flw_')) return null;
  const [row] = await tx
    .select({
      flowId: flows.id,
      name: flows.name,
      status: flows.status,
      version: flows.currentVersion,
      kind: flowTriggers.kind,
      triggerName: flowTriggers.name,
    })
    .from(flows)
    .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id))
    .where(
      and(
        eq(flows.id, flowId as FlowId),
        eq(flows.workspaceId, run.workspaceId),
        isNull(flows.deletedAt),
      ),
    );
  if (!row) return null;
  return {
    flowId: row.flowId,
    name: row.name,
    status: row.status as FlowStatus,
    published: row.version !== null && row.kind !== null,
    triggerKind: (row.kind as TriggerKind | null) ?? null,
    triggerName: row.triggerName ?? null,
  };
}

/** Every child run of a step, all attempts, oldest first, with completed children's outputs. */
async function loadChildren(tx: Tx, stepId: StepId): Promise<ChildRun[]> {
  const rows = await tx
    .select({
      runId: runs.id,
      attempt: runs.parentAttempt,
      item: runs.parentItem,
      status: runs.status,
      error: runs.error,
    })
    .from(runs)
    .where(eq(runs.parentStepId, stepId))
    .orderBy(asc(runs.createdAt), asc(runs.id));
  const completed = rows.filter((r) => r.status === 'completed').map((r) => r.runId);
  const outputs = new Map<RunId, unknown>();
  if (completed.length > 0) {
    const last = await tx
      .selectDistinctOn([steps.runId], { runId: steps.runId, output: steps.output })
      .from(steps)
      .where(and(inArray(steps.runId, completed), eq(steps.status, 'completed')))
      .orderBy(steps.runId, desc(steps.endedAt), desc(steps.createdAt));
    for (const row of last) outputs.set(row.runId, row.output ?? null);
  }
  return rows.map((row) => ({
    runId: row.runId,
    attempt: row.attempt ?? 1,
    item: row.item,
    status: row.status as RunStatus,
    error: row.error,
    output: outputs.get(row.runId) ?? null,
  }));
}

/** The call context of a Run flow or For each step (D-244). */
export async function loadCallContext(
  tx: Tx,
  run: RunRow,
  flowId: string,
  step: { id: StepId; firstAttempt: number },
): Promise<CallContext> {
  return {
    target: await loadTarget(tx, run, flowId),
    children: await loadChildren(tx, step.id),
    stepId: step.id,
    firstAttempt: step.firstAttempt,
  };
}

const isActive = (status: string) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/**
 * True when a child of the step finished that `seen` had as active (or did not have yet), so a
 * step that just parked must look again at once: the wake-up of a child that finished while the
 * step ran found the step busy (D-246).
 */
export async function childrenChangedSince(
  tx: Tx,
  stepId: StepId,
  seen: readonly ChildRun[],
  options: { anyNew?: boolean } = {},
): Promise<boolean> {
  const now = await tx
    .select({ runId: runs.id, status: runs.status })
    .from(runs)
    .where(eq(runs.parentStepId, stepId));
  const before = new Map(seen.map((c) => [c.runId, isActive(c.status)]));
  return now.some((child) => {
    const was = before.get(child.runId);
    // A detached child never wakes its parent: a new one is reason enough to look again.
    if (was === undefined && options.anyNew) return true;
    return !isActive(child.status) && was !== false;
  });
}
