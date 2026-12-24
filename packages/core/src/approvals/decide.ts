// Deciding approvals (SPEC FR-82, FR-84, §2.1, §7.2 step 6; D-98, D-114, D-132). A member whose role
// may decide approvals (Owner, Admin, Approver), and is at or above the role the approval step
// requires, approves or rejects a pending approval. The decision is atomic: in one withTenant()
// transaction the run row and then the approval row are locked (the same order as a run cancel, so
// the two never deadlock), the first decision wins and any later one gets a Conflict, the decision
// and `approval.granted | approval.rejected` are written, and the run is resumed through the engine
// port on the `approved` or `rejected` output. If the run is no longer waiting at the approval's
// step, nothing is written.
//
// The ledger entry has the person as the actor and names only the step and the flow (D-95); the
// comment stays on the approval row and in the step output, where redaction reaches it. A member
// covering for an away colleague (D-280) may decide what that colleague could; the entry then
// carries `coveringFor`.

import { authorize } from '@weir/auth/authz';
import {
  type ApprovalId,
  defaultNotifier,
  isId,
  type JobQueue,
  jobQueue,
  type Notifier,
  type RunId,
  type StepId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append, canonicalize, sha256Hex } from '@weir/ledger';
import {
  APPROVAL_COPY,
  APPROVAL_SUMMARY,
  APPROVAL_VALUES_COPY,
  type ApprovalDecision,
  type ApprovalStepOutput,
  approvalFormFieldsSchema,
  approvalLedgerType,
  approvalRoleAllows,
  Conflict,
  checkApprovalValues,
  type DecideApprovalInput,
  decideApprovalSchema,
  Forbidden,
  isApprovalRole,
  NotFound,
  type ParkedStepResolution,
  prefilledApprovalValues,
  QUEUE_NAMES,
  ValidationFailed,
  workspaceChannel,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import type { ApprovalActor } from './actor';
import { decideRight } from './delegate';

const { approvals, flows, runs } = schema;

export type { ApprovalActor } from './actor';

/** A parked step to complete through `port` (the engine's resume port, D-104, D-132). */
export interface ParkedStepResume {
  runId: RunId;
  stepId: StepId;
  port: ApprovalDecision;
  output: ApprovalStepOutput;
  logs: NonNullable<ParkedStepResolution['logs']>;
}

/**
 * Completes the parked step of a waiting run and moves the run on, inside the caller's transaction
 * (which holds the run row). Returns false when the run is not waiting at that step. The engine's
 * `resumeWaitingStep()` fits this port; core's default hands the decision to the engine's next
 * `run.advance` instead ({@link queuedStepResume}), because core cannot import the engine.
 */
export type StepResumePort = (
  tx: Tx,
  tenant: TenantCtx,
  input: ParkedStepResume,
) => Promise<boolean>;

export interface DecideApprovalDeps {
  /** Defaults to the system clock. */
  now?: () => Date;
  /** Defaults to the pg-boss producer of @weir/db. */
  queue?: JobQueue;
  /** Defaults to {@link queuedStepResume} with `queue`. */
  resume?: StepResumePort;
  /** Defaults to @weir/db's notifier (D-219: Teams hears the decision). */
  notifier?: Notifier;
}

export interface DecidedApproval {
  approvalId: ApprovalId;
  runId: RunId;
  status: ApprovalDecision;
  decidedAt: string;
}

/**
 * The default resume port (D-132): the run goes back to `running` with the decision on
 * `wait_for.resolution`, and a `run.advance` is scheduled at once (D-114). The engine's advancer
 * then completes the parked step through the decision's port, writing `step.completed` and moving
 * the run on, as soon as a worker picks the job up (FR-84 "resumes the run immediately").
 */
export function queuedStepResume(queue: JobQueue = jobQueue): StepResumePort {
  return async (tx, _tenant, input) => {
    const [run] = await tx
      .select({ status: runs.status, waitFor: runs.waitFor, workspaceId: runs.workspaceId })
      .from(runs)
      .where(eq(runs.id, input.runId));
    if (run?.status !== 'waiting' || run.waitFor?.stepId !== input.stepId) return false;
    const resolution: ParkedStepResolution = {
      stepId: input.stepId,
      port: input.port,
      output: input.output,
      logs: input.logs,
    };
    await tx
      .update(runs)
      .set({ status: 'running', waitFor: { ...run.waitFor, resolution } })
      .where(eq(runs.id, input.runId));
    await queue.schedule(
      tx,
      QUEUE_NAMES.runAdvance,
      { runId: input.runId },
      { singletonKey: input.runId },
    );
    return true;
  };
}

/** sha256_hex(JCS(comment)): anchors a comment in the ledger without copying it (D-132). */
const commentHash = (comment: string | null) =>
  comment === null ? null : sha256Hex(canonicalize(comment));

/**
 * Approves or rejects pending approval `approvalId` (FR-82, FR-84). Throws Forbidden for a role
 * that may not decide it, NotFound outside the actor's workspace, ValidationFailed for a reject
 * without a comment, and Conflict when it was already decided or withdrawn, or its run is no
 * longer waiting for it.
 */
export async function decideApproval(
  actor: ApprovalActor,
  workspaceId: WorkspaceId,
  approvalId: string,
  input: DecideApprovalInput,
  deps: DecideApprovalDeps = {},
): Promise<DecidedApproval> {
  authorize(actor, 'approvals:decide');
  const { tenant } = actor;
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  if (!isId('apr', approvalId)) throw new NotFound(APPROVAL_COPY.notFound);
  const {
    decision,
    comment = null,
    values: givenValues,
  } = parseInput(decideApprovalSchema, input, 'Check the decision and try again.');
  const queue = deps.queue ?? jobQueue;
  const resume = deps.resume ?? queuedStepResume(queue);
  const now = (deps.now ?? (() => new Date()))();
  const decidedBy =
    // Console sessions act as `user` (identity/tenancy.ts userActor), services as `human`.
    (tenant.actor.kind === 'human' || tenant.actor.kind === 'user') && isId('usr', tenant.actor.id)
      ? (tenant.actor.id as UserId)
      : null;

  return span(
    'approval.decide',
    { orgId: tenant.orgId, workspaceId, 'weir.approval_id': approvalId },
    () =>
      withTenant(tenant, async (tx): Promise<DecidedApproval> => {
        const [found] = await tx
          .select({ runId: approvals.runId })
          .from(approvals)
          .where(and(eq(approvals.id, approvalId), eq(approvals.workspaceId, workspaceId)));
        if (!found) throw new NotFound(APPROVAL_COPY.notFound);
        // Run first, then approval: the order a run cancel takes too.
        await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, found.runId)).for('update');
        const [approval] = await tx
          .select({
            id: approvals.id,
            status: approvals.status,
            role: approvals.role,
            runId: approvals.runId,
            stepId: approvals.stepId,
            nodeId: approvals.nodeId,
            stepName: approvals.stepName,
            title: approvals.title,
            test: runs.test,
            flowId: approvals.flowId,
            flowName: flows.name,
            slaDueAt: approvals.slaDueAt,
            correlationId: approvals.correlationId,
            fields: approvals.fields,
          })
          .from(approvals)
          .innerJoin(flows, eq(flows.id, approvals.flowId))
          .innerJoin(runs, eq(runs.id, approvals.runId))
          .where(eq(approvals.id, approvalId))
          .for('update', { of: approvals });
        if (!approval) throw new NotFound(APPROVAL_COPY.notFound);
        if (approval.status === 'withdrawn') throw new Conflict(APPROVAL_COPY.withdrawn);
        if (approval.status !== 'pending') throw new Conflict(APPROVAL_COPY.alreadyDecided);
        // D-280: a member covering for an away colleague may decide what that colleague could.
        let coveringFor: UserId | null = null;
        if (!isApprovalRole(approval.role) || !approvalRoleAllows(actor.role, approval.role)) {
          const right = decidedBy
            ? await decideRight(tx, tenant.orgId, decidedBy, actor.role, approval.role, now)
            : null;
          if (!right?.coveringFor) {
            throw new Forbidden(
              APPROVAL_COPY.roleRequired(isApprovalRole(approval.role) ? approval.role : 'owner'),
            );
          }
          coveringFor = right.coveringFor.userId;
        }

        // D-314: approving checks the approver's values against the stored fields (omitted keys
        // keep their prefilled value); rejecting keeps the prefilled values and stores none.
        const form = approvalFormFieldsSchema.safeParse(approval.fields ?? []);
        const fields = form.success ? form.data : [];
        let values: Record<string, string | number | null> | null = null;
        let edited: string[] = [];
        if (fields.length > 0) {
          if (decision === 'approved') {
            const checked = checkApprovalValues(fields, givenValues ?? {});
            if (!checked.ok) {
              throw new ValidationFailed(
                APPROVAL_VALUES_COPY.invalid,
                checked.issues.map((issue) => ({
                  path: `values.${issue.key}`,
                  message: issue.message,
                })),
              );
            }
            values = checked.values;
            edited = checked.edited;
          }
        }

        const decidedAt = now.toISOString();
        await tx
          .update(approvals)
          .set({ status: decision, decidedBy, decidedAt, comment, ...(values ? { values } : {}) })
          .where(eq(approvals.id, approvalId));
        await append(tx, tenant, {
          workspaceId,
          type: approvalLedgerType(decision),
          actor: tenant.actor,
          subject: { kind: 'approval', id: approvalId },
          correlationId: approval.correlationId,
          summary: APPROVAL_SUMMARY.decided(approval.stepName, approval.flowName, decision),
          payload: {
            approvalId,
            runId: approval.runId,
            stepId: approval.stepId,
            nodeId: approval.nodeId,
            flowId: approval.flowId,
            decision,
            role: approval.role,
            decidedBy,
            pastSla: Date.parse(approval.slaDueAt) <= now.getTime(),
            commentHash: commentHash(comment),
            // D-314: which fields the approver changed, never the values (D-95).
            ...(fields.length > 0 ? { editedKeys: edited } : {}),
            ...(coveringFor ? { coveringFor } : {}),
          },
        });
        const output: ApprovalStepOutput = {
          approvalId,
          decision,
          decidedBy,
          decidedAt,
          comment,
          ...(fields.length > 0
            ? { values: values ?? prefilledApprovalValues(fields), edited }
            : {}),
        };
        const resumed = await resume(tx, tenant, {
          runId: approval.runId,
          stepId: approval.stepId,
          port: decision,
          output,
          logs: [
            {
              level: 'info',
              msg:
                tenant.actor.kind === 'api_key'
                  ? APPROVAL_COPY.log.decidedViaApi(decision)
                  : APPROVAL_COPY.log.decided(decision),
            },
          ],
        });
        // Rolls everything back: the decision cannot take effect on a run that moved on.
        if (!resumed) throw new Conflict(APPROVAL_COPY.runNotWaiting);
        // The SLA no longer matters (D-28: the job would ignore it anyway).
        await queue.cancelQueued(tx, QUEUE_NAMES.approvalSla, approvalId);
        // D-219: channels outside Weir (Teams) hear the outcome; the bell has no row for it.
        await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
          workspaceId,
          now,
          notice: {
            kind: 'approval_decided',
            approvalId,
            title: approval.title,
            flowName: approval.flowName,
            decision,
            decidedBy: decidedBy ? tenant.actor.label : null,
            test: approval.test,
          },
        });
        await tx.execute(
          sql`select pg_notify(${workspaceChannel(workspaceId)}, ${JSON.stringify({ t: 'run', id: approval.runId })})`,
        );
        return { approvalId, runId: approval.runId, status: decision, decidedAt };
      }),
  );
}
