// Reading approvals for the console's Approvals inbox, the sidebar badge and the Overview "Needs a
// person" card (SPEC FR-80, FR-81, FR-83, §2.1; prototype main-pages.md §1.3 and §7; D-98, D-132,
// D-135, D-279, D-280). Every read runs in withTenant() for the reader's organisation and workspace (RLS,
// SEC-01) and needs `runs:read`: everyone who may read runs may read the approvals that pause
// them. Whether the reader may decide an item is worked out here from the member's role and the
// role the approval step requires (or the role of an away member the reader covers, D-280), so the
// page only offers the decision to people the decision service (decide.ts) will accept.

import { authorize, roleCan } from '@weir/auth/authz';
import { type ApprovalId, isId, schema, type Tx, type WorkspaceId, withTenant } from '@weir/db';
import {
  APPROVAL_COPY,
  APPROVAL_COUNT_CAP,
  type ApprovalContextRow,
  type ApprovalFormField,
  type ApprovalInboxRequest,
  type ApprovalOutcomes,
  type ApprovalRisk,
  type ApprovalStatus,
  type ApprovalSubject,
  type ApprovalTab,
  approvalContextRows,
  approvalFormFieldsSchema,
  approvalInboxRequestSchema,
  approvalListLine,
  approvalOutcomes,
  approvalRecommendationSchema,
  approvalRoleAllows,
  isApprovalRole,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, inArray, isNull, ne, type SQL, sql } from 'drizzle-orm';
import { type CoveredMember, coveredMembers, coverFor } from '../alerts/covered';
import type { RunsReader } from '../runs/query';

const { approvals, flows, runs, agents, members, users } = schema;

/** Who reads: the console request's tenant context, workspace and role (D-88). */
export type ApprovalReader = RunsReader;

/** One card of the inbox list (prototype §7). */
export interface ApprovalListItem {
  id: string;
  title: string;
  status: ApprovalStatus;
  risk: ApprovalRisk;
  /** The step's SLA as written (ISO 8601 duration). */
  sla: string;
  slaDueAt: string;
  slaBreachedAt: string | null;
  createdAt: string;
  decidedAt: string | null;
  /** The deciding member's name; null when the engine withdrew it or the member left. */
  decidedByName: string | null;
  /** True when a person decided or withdrew it (false: the engine withdrew it). */
  decidedByPerson: boolean;
  flowId: string;
  flowName: string;
  runId: string;
  /** D-32: approvals of test runs carry a "Test" badge. */
  test: boolean;
  /** Guest or client, and reservation or city, from the context (prototype list lines). */
  subject: ApprovalSubject;
  /** D-279: the member it was last delegated to, while pending; null when not delegated. */
  delegatedToName: string | null;
  /** D-279: delegated to the reader. */
  delegatedToYou: boolean;
  /** D-280: the away member through whom the reader may decide it, while pending; else null. */
  coveringFor: string | null;
  /** D-314: the approval has editable fields, so approving opens the edit dialog. */
  hasFields: boolean;
}

export interface ApprovalCounts {
  pending: number;
  /** Approved, rejected and withdrawn; counted up to APPROVAL_COUNT_CAP + 1. */
  decided: number;
}

/** The detail card (FR-81: recommendation, context, what happens if approved or rejected). */
export interface ApprovalDetail extends ApprovalListItem {
  stepName: string;
  flowDeleted: boolean;
  role: string;
  recommendation: {
    agentId: string | null;
    /** The agent's name, or null when it no longer exists in this workspace. */
    agentName: string | null;
    stepName: string;
    decision: string;
    reason: string | null;
  } | null;
  /** FR-80 requesting agent (origin of the chain); null means "System". */
  requestedBy: { agentId: string; agentName: string | null } | null;
  context: ApprovalContextRow[];
  outcomes: ApprovalOutcomes;
  comment: string | null;
  /** True when the reader may decide this approval now (SPEC §2.1, D-98). */
  canDecide: boolean;
  /** Why a pending approval cannot be decided by this reader, or null. */
  decideBlocked: string | null;
  /** D-279: who delegated it, while pending and delegated. */
  delegatedByName: string | null;
  /** D-279: the reader may hand it to another member (the same right as deciding). */
  canDelegate: boolean;
  /** D-314: longer text for the approver, rendered when the approval was created; or null. */
  details: string | null;
  /** D-314: the editable fields with their prefilled values (empty when the step has none). */
  fields: ApprovalFormField[];
  /** D-314: the approved values by key; null while pending, when rejected or without fields. */
  values: Record<string, unknown> | null;
}

/** D-280: someone the reader covers today, for the inbox's "Covering for" banner. */
export interface ApprovalCover {
  name: string;
  endsOn: string;
}

function readContext(reader: ApprovalReader): WorkspaceId {
  authorize(reader, 'runs:read');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

const spanAttributes = (reader: ApprovalReader) => ({
  orgId: reader.tenant.orgId,
  workspaceId: reader.workspace.id,
});

function tabCondition(tab: ApprovalTab): SQL {
  return tab === 'pending' ? eq(approvals.status, 'pending') : ne(approvals.status, 'pending');
}

const listColumns = {
  id: approvals.id,
  title: approvals.title,
  status: approvals.status,
  risk: approvals.risk,
  sla: approvals.sla,
  slaDueAt: approvals.slaDueAt,
  slaBreachedAt: approvals.slaBreachedAt,
  createdAt: approvals.createdAt,
  decidedAt: approvals.decidedAt,
  decidedBy: approvals.decidedBy,
  flowId: approvals.flowId,
  flowName: flows.name,
  runId: approvals.runId,
  test: runs.test,
  delegatedTo: approvals.delegatedTo,
  // D-314: whether Approve needs the edit dialog (the fields themselves are read by the detail).
  hasFields: sql<boolean>`${approvals.fields} is not null`,
  // Only the four values the list line reads leave the database, not the whole context.
  line: sql<Record<string, unknown>>`jsonb_build_object(
    'guestName', ${approvals.context}->'guestName',
    'clientId', ${approvals.context}->'clientId',
    'reservationId', ${approvals.context}->'reservationId',
    'city', ${approvals.context}->'city')`,
};

interface ListRow {
  id: string;
  title: string;
  status: ApprovalStatus;
  risk: ApprovalRisk;
  sla: string;
  slaDueAt: string;
  slaBreachedAt: string | null;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  flowId: string;
  flowName: string;
  runId: string;
  test: boolean;
  delegatedTo: string | null;
  hasFields: boolean;
  line: Record<string, unknown>;
}

/** Names of these users, limited to members of the reader's organisation (RLS on members). */
async function memberNames(tx: Tx, userIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .selectDistinct({ id: users.id, name: users.name })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(inArray(members.userId, ids as never[]));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** What the reader brings to every item: who they are, their role and whom they cover. */
interface ReaderScope {
  userId: string | null;
  role: string;
  covered: CoveredMember[];
}

/** The reader's user ID when a member reads (console sessions), else null. */
function readerUserId(reader: ApprovalReader): string | null {
  const { actor } = reader.tenant;
  return (actor.kind === 'user' || actor.kind === 'human') && isId('usr', actor.id)
    ? actor.id
    : null;
}

async function readerScope(tx: Tx, reader: ApprovalReader, now: Date): Promise<ReaderScope> {
  const userId = readerUserId(reader);
  const covered =
    userId && roleCan(reader.role, 'approvals:decide')
      ? await coveredMembers(tx, reader.tenant.orgId, userId, now)
      : [];
  return { userId, role: reader.role, covered };
}

/** The away member through whom the reader may decide (only when their own role may not). */
function coveringName(scope: ReaderScope, status: ApprovalStatus, required: string): string | null {
  if (status !== 'pending' || scope.covered.length === 0) return null;
  if (approvalDecideBlocked(scope.role, required) === null) return null;
  return coverFor(scope.covered, required)?.name ?? null;
}

/** D-314: the stored fields, or none when they cannot be read. */
function formFields(raw: unknown): ApprovalFormField[] {
  if (raw === null || raw === undefined) return [];
  const parsed = approvalFormFieldsSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

function toListItem(
  row: ListRow & { role?: string },
  names: Map<string, string>,
  scope?: ReaderScope,
): ApprovalListItem {
  const pending = row.status === 'pending';
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    risk: row.risk,
    sla: row.sla,
    slaDueAt: row.slaDueAt,
    slaBreachedAt: row.slaBreachedAt,
    createdAt: row.createdAt,
    decidedAt: row.decidedAt,
    decidedByName: row.decidedBy ? (names.get(row.decidedBy) ?? null) : null,
    decidedByPerson: row.decidedBy !== null,
    flowId: row.flowId,
    flowName: row.flowName,
    runId: row.runId,
    test: row.test,
    subject: approvalListLine(row.line),
    delegatedToName: pending && row.delegatedTo ? (names.get(row.delegatedTo) ?? null) : null,
    delegatedToYou: pending && row.delegatedTo !== null && row.delegatedTo === scope?.userId,
    coveringFor: scope && row.role ? coveringName(scope, row.status, row.role) : null,
    hasFields: row.hasFields === true,
  };
}

/**
 * One tab of the inbox (FR-81, prototype §7): pending oldest first, decided by decision time,
 * newest first; at most `limit` (1..80) items.
 */
export async function listApprovals(
  reader: ApprovalReader,
  input: ApprovalInboxRequest = {},
): Promise<ApprovalListItem[]> {
  const workspaceId = readContext(reader);
  const parsed = approvalInboxRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationFailed(
      'The approvals request is not valid.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  const { tab, limit } = parsed.data;
  const order =
    tab === 'pending'
      ? [asc(approvals.createdAt), asc(approvals.id)]
      : [desc(approvals.decidedAt), desc(approvals.id)];
  return span('approvals.list', { ...spanAttributes(reader), 'weir.tab': tab }, () =>
    withTenant(reader.tenant, async (tx) => {
      const rows: Array<ListRow & { role: string }> = await tx
        .select({ ...listColumns, role: approvals.role })
        .from(approvals)
        .innerJoin(flows, eq(flows.id, approvals.flowId))
        .innerJoin(runs, eq(runs.id, approvals.runId))
        .where(and(eq(approvals.workspaceId, workspaceId), tabCondition(tab)))
        .orderBy(...order)
        .limit(limit);
      const names = await memberNames(
        tx,
        rows.flatMap((row) => [row.decidedBy, row.delegatedTo].filter((id) => id !== null)),
      );
      const scope = await readerScope(tx, reader, new Date());
      return rows.map((row) => toListItem(row, names, scope));
    }),
  );
}

/** Tab counts (FR-81) and the sidebar badge: pending, and decided up to the cap. */
export async function countApprovals(reader: ApprovalReader): Promise<ApprovalCounts> {
  const workspaceId = readContext(reader);
  return span('approvals.count', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const result = await tx.execute<{ pending: number; decided: number }>(sql`
        select
          (select count(*)::int from ${approvals}
            where ${approvals.workspaceId} = ${workspaceId} and ${approvals.status} = 'pending')
            as pending,
          (select count(*)::int from (
            select 1 from ${approvals}
            where ${approvals.workspaceId} = ${workspaceId} and ${approvals.status} <> 'pending'
            limit ${APPROVAL_COUNT_CAP + 1}) decided) as decided`);
      const row = result.rows[0];
      return { pending: row?.pending ?? 0, decided: row?.decided ?? 0 };
    }),
  );
}

/** Agent names in this workspace (deleted agents are left out, so they read as unknown). */
async function agentNames(
  tx: Tx,
  workspaceId: WorkspaceId,
  ids: readonly (string | null)[],
): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id): id is string => id !== null && isId('ag', id)))];
  if (wanted.length === 0) return new Map();
  const rows = await tx
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      and(
        eq(agents.workspaceId, workspaceId),
        inArray(agents.id, wanted as never[]),
        isNull(agents.deletedAt),
      ),
    );
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** Why `role` may not decide an approval needing `required`, or null when it may (D-98). */
export function approvalDecideBlocked(role: string, required: string): string | null {
  const needed = isApprovalRole(required) ? required : 'owner';
  if (roleCan(role, 'approvals:decide') && approvalRoleAllows(role, needed)) return null;
  return APPROVAL_COPY.roleRequired(needed);
}

/** One approval with everything the detail card shows (FR-81). NotFound outside the workspace. */
export async function getApproval(reader: ApprovalReader, id: string): Promise<ApprovalDetail> {
  const workspaceId = readContext(reader);
  if (!isId('apr', id)) throw new NotFound(APPROVAL_COPY.notFound);
  return span('approvals.get', { ...spanAttributes(reader), 'weir.approval_id': id }, () =>
    withTenant(reader.tenant, async (tx) => {
      const [row] = await tx
        .select({
          ...listColumns,
          stepName: approvals.stepName,
          nodeId: approvals.nodeId,
          role: approvals.role,
          requestedByAgent: approvals.requestedByAgent,
          recommendation: approvals.recommendation,
          context: approvals.context,
          comment: approvals.comment,
          delegatedBy: approvals.delegatedBy,
          details: approvals.details,
          fields: approvals.fields,
          values: approvals.values,
          flowDeletedAt: flows.deletedAt,
          snapshot: runs.snapshot,
        })
        .from(approvals)
        .innerJoin(flows, eq(flows.id, approvals.flowId))
        .innerJoin(runs, eq(runs.id, approvals.runId))
        .where(and(eq(approvals.workspaceId, workspaceId), eq(approvals.id, id as ApprovalId)))
        .limit(1);
      if (!row) throw new NotFound(APPROVAL_COPY.notFound);

      const recommendation = row.recommendation
        ? approvalRecommendationSchema.safeParse(row.recommendation)
        : null;
      const rec = recommendation?.success ? recommendation.data : null;
      const [names, agentsById] = await Promise.all([
        memberNames(
          tx,
          [row.decidedBy, row.delegatedTo, row.delegatedBy].filter((id) => id !== null),
        ),
        agentNames(tx, workspaceId, [rec?.agentId ?? null, row.requestedByAgent]),
      ]);
      const scope = await readerScope(tx, reader, new Date());
      const item = toListItem(row, names, scope);
      const blocked =
        row.status === 'pending' && item.coveringFor === null
          ? approvalDecideBlocked(reader.role, row.role)
          : null;
      const canDecide = row.status === 'pending' && blocked === null;
      return {
        ...item,
        stepName: row.stepName,
        flowDeleted: row.flowDeletedAt !== null,
        role: row.role,
        recommendation: rec
          ? {
              agentId: rec.agentId,
              agentName: rec.agentId ? (agentsById.get(rec.agentId) ?? null) : null,
              stepName: rec.stepName,
              decision: rec.decision,
              reason: rec.reason,
            }
          : null,
        requestedBy: row.requestedByAgent
          ? {
              agentId: row.requestedByAgent,
              agentName: agentsById.get(row.requestedByAgent) ?? null,
            }
          : null,
        context: approvalContextRows(row.context),
        outcomes: approvalOutcomes(row.snapshot, row.nodeId),
        comment: row.comment,
        canDecide,
        decideBlocked: blocked,
        delegatedByName:
          item.delegatedToName && row.delegatedBy ? (names.get(row.delegatedBy) ?? null) : null,
        canDelegate: canDecide && readerUserId(reader) !== null,
        details: row.details,
        fields: formFields(row.fields),
        values: row.values ?? null,
      };
    }),
  );
}

/** D-280: the members the reader covers today, for the inbox's "Covering for" banner. */
export async function listApprovalCovers(reader: ApprovalReader): Promise<ApprovalCover[]> {
  readContext(reader);
  return withTenant(reader.tenant, async (tx) => {
    const scope = await readerScope(tx, reader, new Date());
    return scope.covered.map(({ name, endsOn }) => ({ name, endsOn }));
  });
}
