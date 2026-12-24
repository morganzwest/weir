// Withdrawing approvals when a person cancels a run (SPEC FR-75; D-28, D-132): in the cancel's
// transaction every pending approval of the run becomes `withdrawn`, with the person as
// `decided_by` and the comment "Run cancelled", and one `approval.withdrawn` entry each is written
// before `run.cancelled`. Their queued SLA jobs are deleted. Runs that end any other way while
// parked (a timeout) are withdrawn by the engine.

import {
  isId,
  type JobQueue,
  type RunId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
} from '@weir/db';
import { append } from '@weir/ledger';
import { APPROVAL_COPY, APPROVAL_SUMMARY, QUEUE_NAMES } from '@weir/schemas';
import { and, eq } from 'drizzle-orm';

const { approvals } = schema;

export interface WithdrawnRun {
  id: RunId;
  workspaceId: WorkspaceId;
  flowId: string;
  flowName: string;
  correlationId: string;
}

/** Withdraws the pending approvals of `run`, which the caller has locked. Returns how many. */
export async function withdrawRunApprovals(
  tx: Tx,
  tenant: TenantCtx,
  run: WithdrawnRun,
  options: { now: Date; queue: JobQueue },
): Promise<number> {
  const decidedBy =
    // Console sessions act as `user` (identity/tenancy.ts userActor), services as `human`.
    (tenant.actor.kind === 'human' || tenant.actor.kind === 'user') && isId('usr', tenant.actor.id)
      ? (tenant.actor.id as UserId)
      : null;
  const withdrawn = await tx
    .update(approvals)
    .set({
      status: 'withdrawn',
      decidedBy,
      decidedAt: options.now.toISOString(),
      comment: APPROVAL_COPY.withdrawnCancelled,
    })
    .where(and(eq(approvals.runId, run.id), eq(approvals.status, 'pending')))
    .returning({ id: approvals.id, stepId: approvals.stepId, stepName: approvals.stepName });
  for (const approval of withdrawn) {
    await append(tx, tenant, {
      workspaceId: run.workspaceId,
      type: 'approval.withdrawn',
      actor: tenant.actor,
      subject: { kind: 'approval', id: approval.id },
      correlationId: run.correlationId as never,
      summary: APPROVAL_SUMMARY.withdrawn(approval.stepName, run.flowName),
      payload: {
        approvalId: approval.id,
        runId: run.id,
        stepId: approval.stepId,
        runStatus: 'cancelled',
        decidedBy,
      },
    });
    await options.queue.cancelQueued(tx, QUEUE_NAMES.approvalSla, approval.id);
  }
  return withdrawn.length;
}
