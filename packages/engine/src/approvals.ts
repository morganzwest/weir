// Approvals in the engine (SPEC FR-73, FR-80, FR-83, §7.3 `approval.sla`; D-28, D-95, D-114,
// D-132): creating the approval when a run parks at an approval step, marking it past SLA when its
// `approval.sla` job fires, and withdrawing it when the run ends without a decision (a timeout).
// Deciding lives in @weir/core (people decide through the console and the API); the decision
// reaches the run through the parked step's resolution (see `advance.ts`).
//
// Ledger entries have the flow as actor and the approval as subject. Summaries name the step and
// the flow only: the title is rendered from event data and may name a guest (D-95). Payloads carry
// IDs, the role, times and hashes, never the title, the context, the agent's reason or a comment.

import {
  type AgentId,
  type ApprovalId,
  approvalTenant,
  defaultNotifier,
  isId,
  newId,
  type RunId,
  type StepId,
  schema,
  type TenantCtx,
  type Tx,
  withTenant,
} from '@weir/db';
import { append, canonicalize, sha256Hex } from '@weir/ledger';
import {
  APPROVAL_COPY,
  APPROVAL_FIELD_LIMITS,
  APPROVAL_LIMITS,
  APPROVAL_SUMMARY,
  type ApprovalFormField,
  type ApprovalRecommendation,
  type ApprovalRisk,
  approvalContextOf,
  DEFAULT_APPROVAL_RISK,
  type FinalRunStatus,
  type FlowNodeOf,
  parseDuration,
  QUEUE_NAMES,
  renderedApprovalField,
  renderTemplateText,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, sql } from 'drizzle-orm';
import { notBefore } from './clock';
import {
  appendLogs,
  engineTenant,
  listSteps,
  notifyRun,
  queueOf,
  type RunRow,
  updateStep,
} from './store';
import type { EngineDeps, RunContext } from './types';

const { approvals, contracts, events, flows, runs, steps } = schema;

type ApprovalRun = Pick<
  RunRow,
  'id' | 'orgId' | 'workspaceId' | 'flowId' | 'flowName' | 'correlationId' | 'test'
>;

/** The stored SLA of an approval whose node SLA does not parse: due at once. */
const UNREADABLE_SLA = 'PT0S';

const jsonHash = (value: unknown): string => sha256Hex(canonicalize(value ?? null));

function clipTitle(text: string, fallback: string): string {
  const title = text.replace(/\s+/g, ' ').trim();
  if (title === '') return fallback;
  return title.length <= APPROVAL_LIMITS.titleMax
    ? title
    : `${title.slice(0, APPROVAL_LIMITS.titleMax - 1)}…`;
}

/** The node's title rendered against the run (FR-80), or the step name when it renders empty. */
function titleOf(node: FlowNodeOf<'approval'>, context: RunContext): string {
  try {
    return clipTitle(renderTemplateText(node.cfg.title, context.template).value, node.name);
  } catch {
    return node.name;
  }
}

/** A template rendered against the run, or `''` when it cannot be rendered. */
function renderOrBlank(template: string, context: RunContext): string {
  try {
    return renderTemplateText(template, context.template).value;
  } catch {
    return '';
  }
}

/** D-314: the node's details rendered against the run, cut to the limit; null when blank. */
export function detailsOf(node: FlowNodeOf<'approval'>, context: RunContext): string | null {
  if (!node.cfg.details) return null;
  const text = renderOrBlank(node.cfg.details, context).trim();
  if (text === '') return null;
  const max = APPROVAL_FIELD_LIMITS.detailsMax;
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** D-314: the node's editable fields with their values rendered against the run; null when none. */
export function fieldsOf(
  node: FlowNodeOf<'approval'>,
  context: RunContext,
): ApprovalFormField[] | null {
  const fields = node.cfg.fields ?? [];
  if (fields.length === 0) return null;
  return fields.map((field) =>
    renderedApprovalField(field, field.value ? renderOrBlank(field.value, context) : ''),
  );
}

/** Prototype rule (D-132): the trigger contract's risk, else `medium`. */
async function riskOf(tx: Tx, context: RunContext): Promise<ApprovalRisk> {
  const contractId = context.event.contractId;
  if (!contractId) return DEFAULT_APPROVAL_RISK;
  const [row] = await tx
    .select({ risk: contracts.risk })
    .from(contracts)
    .where(eq(contracts.id, contractId as never));
  return row?.risk ?? DEFAULT_APPROVAL_RISK;
}

/**
 * FR-80 "requesting agent (origin of the chain)": the first accepted agent-sourced event in the
 * chain with the run's test flag (a blocked event or a test event never requested a live run).
 */
async function requestingAgent(tx: Tx, run: ApprovalRun): Promise<AgentId | null> {
  const [row] = await tx
    .select({ id: sql<string | null>`${events.source}->>'id'` })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, run.workspaceId),
        eq(events.correlationId, run.correlationId),
        eq(events.status, 'accepted'),
        eq(events.test, run.test),
        sql`${events.source}->>'kind' = 'agent'`,
      ),
    )
    .orderBy(asc(events.ts), asc(events.id))
    .limit(1);
  const id = row?.id ?? null;
  return id && isId('ag', id) ? id : null;
}

/** FR-80 recommendation: the decision and reason of the run's latest completed agent step. */
async function recommendationOf(tx: Tx, runId: RunId): Promise<ApprovalRecommendation | null> {
  const agentSteps = (await listSteps(tx, runId)).filter(
    (s) => s.type === 'agent' && s.status === 'completed',
  );
  const latest = agentSteps.at(-1);
  if (!latest) return null;
  const output = latest.output as { decision?: unknown; reason?: unknown } | null;
  if (typeof output?.decision !== 'string') return null;
  const agentId = (latest.agent as { agentId?: unknown } | null)?.agentId;
  return {
    agentId: typeof agentId === 'string' ? agentId : null,
    stepName: latest.name,
    decision: output.decision,
    reason: typeof output.reason === 'string' ? output.reason : null,
  };
}

/**
 * Creates the approval of a run parking at an approval step (FR-73, FR-80), in the parking
 * transaction: the request with its recommendation and context, `approval.requested`, and the
 * `approval.sla` job at the due time (D-114 scheduling). A step that already has a pending
 * approval keeps it (the run was parked there before), so this is safe to repeat.
 */
export async function requestApproval(
  tx: Tx,
  tenant: TenantCtx,
  run: ApprovalRun,
  node: FlowNodeOf<'approval'>,
  step: { id: StepId; name: string },
  context: RunContext,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'approvalHooks' | 'notifier'>,
): Promise<ApprovalId> {
  const [pending] = await tx
    .select({ id: approvals.id })
    .from(approvals)
    .where(and(eq(approvals.stepId, step.id), eq(approvals.status, 'pending')));
  if (pending) return pending.id;

  const now = deps.clock.now();
  const sla = parseDuration(node.cfg.sla);
  // Definitions are validated before they run (D-98); an unreadable SLA is due at once and is
  // stored as `PT0S`, so the row always meets the `approvals_sla_check` length rule.
  const slaDueAt = new Date(now.getTime() + (sla.ok ? sla.duration.ms : 0)).toISOString();
  const slaIso = sla.ok ? sla.duration.iso : UNREADABLE_SLA;
  const recommendation = await recommendationOf(tx, run.id);
  const requestedByAgent = await requestingAgent(tx, run);
  const risk = await riskOf(tx, context);
  const approvalContext = approvalContextOf(context.event.data);
  const id = newId('apr');
  const title = titleOf(node, context);
  const details = detailsOf(node, context);
  const fields = fieldsOf(node, context);
  await tx.insert(approvals).values({
    id,
    orgId: run.orgId,
    workspaceId: run.workspaceId,
    runId: run.id,
    stepId: step.id,
    flowId: run.flowId,
    nodeId: node.id,
    stepName: step.name,
    title,
    details,
    fields: fields as unknown as Record<string, unknown>[] | null,
    role: node.cfg.role,
    approverGroupId: node.cfg.approverGroupId ?? null,
    sla: slaIso,
    slaDueAt,
    risk,
    requestedByAgent,
    recommendation: recommendation as unknown as Record<string, unknown> | null,
    context: approvalContext,
    correlationId: run.correlationId,
  });
  await append(tx, tenant, {
    workspaceId: run.workspaceId,
    type: 'approval.requested',
    actor: { kind: 'flow', id: run.flowId, label: run.flowName },
    subject: { kind: 'approval', id },
    correlationId: run.correlationId,
    summary: APPROVAL_SUMMARY.requested(step.name, run.flowName),
    payload: {
      approvalId: id,
      runId: run.id,
      stepId: step.id,
      nodeId: node.id,
      flowId: run.flowId,
      role: node.cfg.role,
      approverGroupId: node.cfg.approverGroupId ?? null,
      sla: sla.ok ? sla.duration.iso : null,
      slaDueAt,
      risk,
      requestedByAgent,
      recommendation: recommendation
        ? { agentId: recommendation.agentId, decision: recommendation.decision }
        : null,
      contextHash: jsonHash(approvalContext),
      // D-314: what the approver is shown and may edit, anchored by hash and keys (D-95).
      ...(details ? { detailsHash: jsonHash(details) } : {}),
      ...(fields ? { fieldKeys: fields.map((f) => f.key), fieldsHash: jsonHash(fields) } : {}),
      test: run.test,
    },
  });
  await queueOf(deps).schedule(
    tx,
    QUEUE_NAMES.approvalSla,
    { approvalId: id },
    { singletonKey: id, startAfter: new Date(slaDueAt) },
  );
  // FR-122, D-133: the members who may decide it are told (never for a test run, D-32).
  await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
    workspaceId: run.workspaceId,
    now,
    notice: {
      kind: 'approval_needed',
      approvalId: id,
      title,
      flowName: run.flowName,
      role: node.cfg.role,
      test: run.test,
    },
  });
  await deps.approvalHooks?.requested?.({
    tx,
    tenant,
    approvalId: id,
    runId: run.id,
    workspaceId: run.workspaceId,
    flowName: run.flowName,
    stepName: step.name,
    role: node.cfg.role,
    test: run.test,
  });
  return id;
}

/**
 * Withdraws the run's pending approvals when it ends without a decision (D-28, D-132): a timeout
 * or a failure while parked. The engine is the actor, so `decided_by` stays null. Run cancels by a
 * person withdraw in @weir/core instead, with the person as the actor.
 */
export async function withdrawRunApprovals(
  tx: Tx,
  tenant: TenantCtx,
  run: ApprovalRun,
  status: FinalRunStatus,
  deps: Pick<EngineDeps, 'clock' | 'queue'>,
): Promise<number> {
  const now = deps.clock.now().toISOString();
  const comment =
    status === 'cancelled'
      ? APPROVAL_COPY.withdrawnCancelled
      : APPROVAL_COPY.withdrawnEnded(status);
  const withdrawn = await tx
    .update(approvals)
    .set({ status: 'withdrawn', decidedAt: now, decidedBy: null, comment })
    .where(and(eq(approvals.runId, run.id), eq(approvals.status, 'pending')))
    .returning({ id: approvals.id, stepId: approvals.stepId, stepName: approvals.stepName });
  for (const approval of withdrawn) {
    await append(tx, tenant, {
      workspaceId: run.workspaceId,
      type: 'approval.withdrawn',
      actor: { kind: 'flow', id: run.flowId, label: run.flowName },
      subject: { kind: 'approval', id: approval.id },
      correlationId: run.correlationId,
      summary: APPROVAL_SUMMARY.withdrawn(approval.stepName, run.flowName),
      payload: {
        approvalId: approval.id,
        runId: run.id,
        stepId: approval.stepId,
        runStatus: status,
      },
    });
    await queueOf(deps).cancelQueued(tx, QUEUE_NAMES.approvalSla, approval.id);
  }
  return withdrawn.length;
}

export type ApprovalSlaResult = 'breached' | 'not_due' | 'inactive' | 'not_found';

/**
 * Handles an `approval.sla` job (FR-83, §7.3): a pending approval whose SLA has passed is marked
 * (`sla_breached_at`), its step logs it, `approval.sla_breached` is written and the hooks are told
 * (T4.5 notifies admins). Never decides anything (FR-83: no auto-decision). A job that fires early
 * sleeps again until the due time; decided and withdrawn approvals are ignored (D-28).
 */
export async function approvalSlaDue(
  approvalId: ApprovalId,
  deps: Pick<EngineDeps, 'clock' | 'queue' | 'approvalHooks' | 'notifier'>,
): Promise<ApprovalSlaResult> {
  return span('engine.approval.sla', { 'weir.approval_id': approvalId }, async (active) => {
    const where = await approvalTenant(approvalId);
    if (!where) return 'not_found';
    const tenant = engineTenant(where.orgId, where.workspaceId);
    const result = await withTenant(tenant, async (tx): Promise<ApprovalSlaResult> => {
      const [row] = await tx
        .select({
          id: approvals.id,
          status: approvals.status,
          slaDueAt: approvals.slaDueAt,
          slaBreachedAt: approvals.slaBreachedAt,
          sla: approvals.sla,
          role: approvals.role,
          stepId: approvals.stepId,
          stepName: approvals.stepName,
          title: approvals.title,
          runId: approvals.runId,
          workspaceId: approvals.workspaceId,
          flowId: approvals.flowId,
          flowName: flows.name,
          correlationId: approvals.correlationId,
          test: runs.test,
        })
        .from(approvals)
        .innerJoin(flows, eq(flows.id, approvals.flowId))
        .innerJoin(runs, eq(runs.id, approvals.runId))
        .where(eq(approvals.id, approvalId))
        .for('update', { of: approvals });
      if (!row) return 'not_found';
      if (row.status !== 'pending' || row.slaBreachedAt !== null) return 'inactive';
      const now = deps.clock.now();
      if (Date.parse(row.slaDueAt) > now.getTime()) {
        await queueOf(deps).schedule(
          tx,
          QUEUE_NAMES.approvalSla,
          { approvalId },
          { singletonKey: approvalId, startAfter: notBefore(new Date(row.slaDueAt), now) },
        );
        return 'not_due';
      }
      await tx
        .update(approvals)
        .set({ slaBreachedAt: now.toISOString() })
        .where(eq(approvals.id, approvalId));
      const [step] = await tx
        .select({ logs: steps.logs, status: steps.status })
        .from(steps)
        .where(eq(steps.id, row.stepId));
      if (step?.status === 'waiting') {
        await updateStep(tx, row.stepId, {
          logs: appendLogs(step.logs, [{ level: 'warn', msg: APPROVAL_COPY.log.pastSla }], now),
        });
      }
      await append(tx, tenant, {
        workspaceId: row.workspaceId,
        type: 'approval.sla_breached',
        actor: { kind: 'flow', id: row.flowId, label: row.flowName },
        subject: { kind: 'approval', id: approvalId },
        correlationId: row.correlationId,
        summary: APPROVAL_SUMMARY.slaBreached(row.stepName, row.flowName),
        payload: {
          approvalId,
          runId: row.runId,
          stepId: row.stepId,
          sla: row.sla,
          slaDueAt: row.slaDueAt,
          breachedAt: now.toISOString(),
        },
      });
      await notifyRun(tx, row.workspaceId, row.runId);
      // FR-83: owners and admins are told; nothing is decided (D-32: test runs raise nothing).
      await (deps.notifier ?? defaultNotifier).notify(tx, tenant, {
        workspaceId: row.workspaceId,
        now,
        notice: {
          kind: 'approval_sla_breached',
          approvalId,
          title: row.title,
          flowName: row.flowName,
          test: row.test,
        },
      });
      await deps.approvalHooks?.slaBreached?.({
        tx,
        tenant,
        approvalId,
        runId: row.runId,
        workspaceId: row.workspaceId,
        flowName: row.flowName,
        stepName: row.stepName,
        role: row.role,
        test: row.test,
      });
      return 'breached';
    });
    active.setAttribute('weir.approval_sla', result);
    return result;
  });
}
