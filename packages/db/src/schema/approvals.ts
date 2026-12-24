// Approvals (SPEC FR-80..84, §10 `approvals`; D-28, D-98, D-132): created by the engine when a run
// parks at an approval step, decided once by a person, withdrawn when the run stops. Row level
// security, grants, the decided-row guard, the updated_at trigger and approval_tenant() are
// hand-written in the migration (migrations/0018_*.sql).
//
// Only the engine (packages/engine) inserts approvals; the approval service and the run actions in
// packages/core decide and withdraw them. Rows are never deleted (the inbox keeps decided items).

import { sql } from 'drizzle-orm';
import { check, foreignKey, index, jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import type {
  AgentId,
  ApprovalId,
  CorrelationId,
  FlowId,
  OrgId,
  RunId,
  StepId,
  UserId,
  WorkspaceId,
} from '../ids';
import { typeIdCheck as idCheck, isoTimestamp, timestamps } from './columns';
import { organisations } from './core';
import { flows } from './flows';
import { runs } from './runs';
import { steps } from './steps';

/** D-28 statuses (packages/schemas `APPROVAL_STATUSES`). */
export const APPROVAL_STATUS_VALUES = ['pending', 'approved', 'rejected', 'withdrawn'] as const;
export type ApprovalStatusValue = (typeof APPROVAL_STATUS_VALUES)[number];

/** Roles that may be required (D-98, packages/schemas `APPROVAL_ROLES`). */
const APPROVAL_ROLE_VALUES = ['approver', 'admin', 'owner'] as const;
const APPROVAL_RISK_VALUES = ['low', 'medium', 'high'] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(', ');

/** One approval request (FR-80). RLS: rows of `app.org_id` in `app.workspace_ids`. */
export const approvals = pgTable(
  'approvals',
  {
    id: text('id').$type<ApprovalId>().primaryKey(),
    orgId: text('org_id')
      .$type<OrgId>()
      .notNull()
      .references(() => organisations.id, { onDelete: 'restrict' }),
    workspaceId: text('workspace_id').$type<WorkspaceId>().notNull(),
    runId: text('run_id').$type<RunId>().notNull(),
    stepId: text('step_id')
      .$type<StepId>()
      .notNull()
      .references(() => steps.id, { onDelete: 'restrict' }),
    flowId: text('flow_id').$type<FlowId>().notNull(),
    /** The approval node of the run's snapshot. */
    nodeId: text('node_id').notNull(),
    /** The step name when the approval was created: the ledger summaries name it (D-95). */
    stepName: text('step_name').notNull(),
    /** The node's `title` template, rendered against the run (may contain personal data). */
    title: text('title').notNull(),
    /** D-98: the least role that may decide it. */
    role: text('role').$type<(typeof APPROVAL_ROLE_VALUES)[number]>().notNull(),
    /** D-98: optional approver group, opaque until groups exist. */
    approverGroupId: text('approver_group_id'),
    /** The node's SLA as written (ISO 8601 duration, D-11). */
    sla: text('sla').notNull(),
    slaDueAt: isoTimestamp('sla_due_at').notNull(),
    /** FR-83: set once by the `approval.sla` job when the SLA passed while pending. */
    slaBreachedAt: isoTimestamp('sla_breached_at'),
    risk: text('risk').$type<(typeof APPROVAL_RISK_VALUES)[number]>().notNull(),
    /** FR-80: the agent of the first agent-sourced event in the correlation, if any. */
    requestedByAgent: text('requested_by_agent').$type<AgentId>(),
    /** FR-80: `{ agentId, stepName, decision, reason }` of the latest agent step, or null. */
    recommendation: jsonb('recommendation').$type<Record<string, unknown>>(),
    /** FR-80: the trigger data with credentials hidden (D-132). */
    context: jsonb('context').$type<Record<string, unknown>>().notNull(),
    correlationId: text('correlation_id').$type<CorrelationId>().notNull(),
    status: text('status').$type<ApprovalStatusValue>().notNull().default('pending'),
    /** The member who decided or withdrew it; null when the engine withdrew it (D-132). */
    decidedBy: text('decided_by').$type<UserId>(),
    decidedAt: isoTimestamp('decided_at'),
    comment: text('comment'),
    /** D-314: the node's `details` template, rendered against the run (may contain personal data). */
    details: text('details'),
    /**
     * D-314: the editable fields as rendered when the approval was created
     * (`[{ key, label, type, value, required, min?, max? }]`, packages/schemas
     * `approvalFormFieldSchema`), or null when the step has none.
     */
    fields: jsonb('fields').$type<Record<string, unknown>[]>(),
    /** D-314: the approved values by key (null until approved, and for a rejection). */
    values: jsonb('decided_values').$type<Record<string, unknown>>(),
    /** D-279: the member it was last delegated to, by whom and when (all null or all set). */
    delegatedTo: text('delegated_to').$type<UserId>(),
    delegatedBy: text('delegated_by').$type<UserId>(),
    delegatedAt: isoTimestamp('delegated_at'),
    ...timestamps(),
  },
  (t) => [
    idCheck('approvals_id_check', 'id', 'apr'),
    idCheck('approvals_org_id_check', 'org_id', 'org'),
    idCheck('approvals_workspace_id_check', 'workspace_id', 'ws'),
    idCheck('approvals_run_id_check', 'run_id', 'run'),
    idCheck('approvals_step_id_check', 'step_id', 'stp'),
    idCheck('approvals_flow_id_check', 'flow_id', 'flw'),
    idCheck('approvals_correlation_id_check', 'correlation_id', 'cor'),
    idCheck('approvals_requested_by_agent_check', 'requested_by_agent', 'ag'),
    idCheck('approvals_decided_by_check', 'decided_by', 'usr'),
    idCheck('approvals_delegated_to_check', 'delegated_to', 'usr'),
    idCheck('approvals_delegated_by_check', 'delegated_by', 'usr'),
    // The run, and through it the step and flow, must be in the approval's tenant.
    foreignKey({
      name: 'approvals_run_fk',
      columns: [t.runId, t.orgId, t.workspaceId],
      foreignColumns: [runs.id, runs.orgId, runs.workspaceId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'approvals_flow_fk',
      columns: [t.flowId, t.workspaceId],
      foreignColumns: [flows.id, flows.workspaceId],
    }).onDelete('restrict'),
    check('approvals_status_check', sql.raw(`"status" in (${list(APPROVAL_STATUS_VALUES)})`)),
    check('approvals_role_check', sql.raw(`"role" in (${list(APPROVAL_ROLE_VALUES)})`)),
    check('approvals_risk_check', sql.raw(`"risk" in (${list(APPROVAL_RISK_VALUES)})`)),
    check('approvals_node_id_check', sql`${t.nodeId} ~ '^[A-Za-z0-9_-]{1,64}$'`),
    check('approvals_step_name_check', sql`length(${t.stepName}) between 1 and 80`),
    check('approvals_title_check', sql`length(${t.title}) between 1 and 200`),
    check(
      'approvals_group_check',
      sql`${t.approverGroupId} is null or length(${t.approverGroupId}) between 1 and 200`,
    ),
    check('approvals_sla_check', sql`length(${t.sla}) between 2 and 40`),
    check('approvals_context_check', sql`jsonb_typeof(${t.context}) = 'object'`),
    check(
      'approvals_recommendation_check',
      sql`${t.recommendation} is null or jsonb_typeof(${t.recommendation}) = 'object'`,
    ),
    check(
      'approvals_details_check',
      sql`${t.details} is null or length(${t.details}) between 1 and 4000`,
    ),
    check(
      'approvals_fields_check',
      sql`${t.fields} is null or (jsonb_typeof(${t.fields}) = 'array' and jsonb_array_length(${t.fields}) between 1 and 10)`,
    ),
    check(
      'approvals_decided_values_check',
      sql`${t.values} is null or jsonb_typeof(${t.values}) = 'object'`,
    ),
    check('approvals_comment_check', sql`${t.comment} is null or length(${t.comment}) <= 2000`),
    // Pending rows carry no decision; decided rows say when. Rejecting needs a comment (FR-82).
    check(
      'approvals_decision_check',
      sql`(${t.status} = 'pending' and ${t.decidedAt} is null and ${t.decidedBy} is null and ${t.comment} is null)
        or (${t.status} <> 'pending' and ${t.decidedAt} is not null)`,
    ),
    check(
      'approvals_reject_comment_check',
      sql`${t.status} <> 'rejected' or (${t.comment} is not null and length(btrim(${t.comment})) > 0)`,
    ),
    // D-279: a delegation names its delegate and time; the delegating member may have left.
    check(
      'approvals_delegation_check',
      sql`(${t.delegatedTo} is null and ${t.delegatedBy} is null and ${t.delegatedAt} is null)
        or (${t.delegatedTo} is not null and ${t.delegatedAt} is not null)`,
    ),
    index('approvals_org_id_idx').on(t.orgId),
    // Inbox (T4.2): pending and decided tabs, newest first per workspace.
    index('approvals_workspace_status_idx').on(
      t.workspaceId,
      t.status,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index('approvals_run_idx').on(t.runId),
    // DSAR (T6.2): the approvals of a subject's correlations.
    index('approvals_correlation_idx').on(t.workspaceId, t.correlationId),
    // Retention sweep (T6.3, D-34): the approvals of one day.
    index('approvals_workspace_created_idx').on(t.workspaceId, t.createdAt),
    // Retention sweep (Phase 5+6 review, D-156): approvals are swept once decided.
    index('approvals_workspace_decided_idx')
      .on(t.workspaceId, t.decidedAt)
      .where(sql`${t.decidedAt} is not null`),
    // At most one pending approval per step: a re-parked step never raises a second one.
    uniqueIndex('approvals_step_pending_unique').on(t.stepId).where(sql`${t.status} = 'pending'`),
  ],
);
