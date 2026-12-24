// Reading flows (SPEC FR-60, FR-66, FR-68; D-12, D-101). Every member of a workspace may read its
// flows (the builder is read-only for Approver and Viewer). Deleted flows are left out of lists and
// `getFlow` (D-12) but their versions stay readable, because runs pin them (FR-70).

import type { WorkspaceId } from '@weir/db';
import { type FlowId, flows, flowTriggers, flowVersions, type Tx, withTenant } from '@weir/db';
import {
  FLOW_STORAGE_COPY,
  FLOW_STORAGE_LIMITS,
  type FlowCounts,
  type FlowDetail,
  type FlowList,
  type FlowStatus,
  type FlowSummary,
  type FlowVersionDetail,
  type FlowVersionSummary,
  flowDefinitionSchema,
  flowDraftSchema,
  type ListFlowsInput,
  ledgerLikePattern,
  listFlowsSchema,
  NotFound,
  type TriggerKind,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, ilike, isNull, or, type SQL, sql } from 'drizzle-orm';
import { assertFlowAccess, assertFlowId, type FlowActor, parseInput } from './access';

/** The live trigger once published, else the draft's (D-101). */
const triggerKind = sql<TriggerKind>`coalesce(${flowTriggers.kind}, ${flows.draft} #>> '{trigger,kind}')`;
const triggerName = sql<string>`coalesce(${flowTriggers.name}, ${flows.draft} #>> '{trigger,name}', '')`;

const summaryColumns = {
  id: flows.id,
  workspaceId: flows.workspaceId,
  name: flows.name,
  description: flows.description,
  status: flows.status,
  currentVersion: flows.currentVersion,
  triggerKind,
  triggerName,
  hasUnpublishedChanges: sql<boolean>`${flowVersions.definitionHash} is distinct from ${flows.draftHash}`,
  updatedAt: flows.updatedAt,
  publishedBy: flowVersions.publishedBy,
  publishedAt: flowVersions.createdAt,
};

type SummaryRow = {
  id: FlowId;
  workspaceId: WorkspaceId;
  name: string;
  description: string;
  status: FlowStatus;
  currentVersion: number | null;
  triggerKind: TriggerKind;
  triggerName: string;
  hasUnpublishedChanges: boolean;
  updatedAt: string;
  publishedBy: string | null;
  publishedAt: string | null;
};

function toSummary(row: SummaryRow): FlowSummary {
  const { triggerKind: kind, triggerName: name, ...rest } = row;
  return { ...rest, trigger: { kind, name } };
}

/** `flows` with the live version and the routing row joined. */
function summaryQuery(tx: Tx) {
  return tx
    .select(summaryColumns)
    .from(flows)
    .leftJoin(
      flowVersions,
      and(eq(flowVersions.flowId, flows.id), eq(flowVersions.version, flows.currentVersion)),
    )
    .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id));
}

/** The builder's view of a flow that is not deleted, or null. Runs inside the caller's tenant. */
export async function loadFlowDetail(
  tx: Tx,
  workspaceId: WorkspaceId,
  flowId: FlowId,
): Promise<FlowDetail | null> {
  const [row] = await tx
    .select({
      ...summaryColumns,
      draft: flows.draft,
      draftRevision: flows.draftRevision,
      draftHash: flows.draftHash,
      definitionHash: flowVersions.definitionHash,
      createdAt: flows.createdAt,
      createdBy: flows.createdBy,
    })
    .from(flows)
    .leftJoin(
      flowVersions,
      and(eq(flowVersions.flowId, flows.id), eq(flowVersions.version, flows.currentVersion)),
    )
    .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id))
    .where(and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)));
  if (!row) return null;
  const { draft, draftRevision, draftHash, definitionHash, createdAt, createdBy, ...summary } = row;
  return {
    ...toSummary(summary),
    // CONVENTIONS §6: JSONB is parsed at the service boundary. A stored draft always parses.
    draft: flowDraftSchema.parse(draft),
    draftRevision,
    draftHash,
    definitionHash,
    createdAt,
    createdBy,
  };
}

/** The flow list inside the caller's transaction (listFlows, and listFlowRows with its stats). */
export async function loadFlowList(
  tx: Tx,
  workspaceId: WorkspaceId,
  input: ListFlowsInput,
): Promise<FlowList> {
  const { status, search } = parseInput(
    listFlowsSchema,
    input,
    'The flow list filter is not valid.',
  );
  const scope = and(eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt));
  const filters: SQL[] = [];
  if (search !== '') {
    const pattern = ledgerLikePattern(search);
    const matches = or(
      ilike(flows.name, pattern),
      ilike(flows.description, pattern),
      sql`${triggerName} ilike ${pattern}`,
    );
    if (matches) filters.push(matches);
  }
  const statusFilter = status === 'all' ? undefined : eq(flows.status, status);
  const rows = (await summaryQuery(tx)
    .where(and(scope, statusFilter, ...filters))
    .orderBy(desc(flows.updatedAt), desc(flows.id))
    .limit(FLOW_STORAGE_LIMITS.listMax)) as SummaryRow[];

  // Tab counts follow the search but not the status tab (build-pages §2 toolbar).
  const countRows = await tx
    .select({ status: flows.status, n: sql<number>`count(*)::int` })
    .from(flows)
    .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id))
    .where(and(scope, ...filters))
    .groupBy(flows.status);
  const counts: FlowCounts = { all: 0, active: 0, paused: 0, draft: 0 };
  for (const { status: s, n } of countRows) {
    counts[s] = n;
    counts.all += n;
  }
  return { flows: rows.map(toSummary), counts };
}

/**
 * The workspace's flows, most recently updated first, with counts per status (build-pages §2).
 * `search` matches name, description and trigger name, ignoring case. Not paged (D-101).
 */
export async function listFlows(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  input: ListFlowsInput = {},
): Promise<FlowList> {
  assertFlowAccess(reader, workspaceId);
  const { tenant } = reader;
  return span('flow.list', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, (tx) => loadFlowList(tx, workspaceId, input)),
  );
}

/** One flow for the builder. NotFound when deleted or in another workspace. */
export async function getFlow(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<FlowDetail> {
  assertFlowAccess(reader, workspaceId);
  assertFlowId(flowId);
  const { tenant } = reader;
  return span('flow.get', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const detail = await loadFlowDetail(tx, workspaceId, flowId);
      if (!detail) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      return detail;
    }),
  );
}

interface VersionRow {
  flowId: FlowId;
  version: number;
  note: string;
  definitionHash: string;
  publishedBy: string | null;
  createdAt: string;
}

/** Maps a stored version to its history row; `liveVersion` is the flow's current version. */
export function toVersionSummary(row: VersionRow, liveVersion: number | null): FlowVersionSummary {
  return {
    flowId: row.flowId,
    version: row.version,
    note: row.note,
    definitionHash: row.definitionHash,
    publishedBy: row.publishedBy,
    publishedAt: row.createdAt,
    live: row.version === liveVersion,
  };
}

const versionColumns = {
  flowId: flowVersions.flowId,
  version: flowVersions.version,
  note: flowVersions.note,
  definitionHash: flowVersions.definitionHash,
  publishedBy: flowVersions.publishedBy,
  createdAt: flowVersions.createdAt,
};

/** Version history, newest first (FR-68). NotFound when the flow is deleted or elsewhere. */
export async function listFlowVersions(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<FlowVersionSummary[]> {
  assertFlowAccess(reader, workspaceId);
  assertFlowId(flowId);
  const { tenant } = reader;
  return span('flow.list_versions', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [flow] = await tx
        .select({ currentVersion: flows.currentVersion })
        .from(flows)
        .where(
          and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)),
        );
      if (!flow) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      const rows = await tx
        .select(versionColumns)
        .from(flowVersions)
        .where(eq(flowVersions.flowId, flowId))
        .orderBy(desc(flowVersions.version));
      return rows.map((row) => toVersionSummary(row, flow.currentVersion));
    }),
  );
}

/**
 * One published version with its definition (FR-66, FR-70). Also works for a deleted flow, whose
 * runs still show the version they ran (D-12).
 */
export async function getFlowVersion(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  version: number,
): Promise<FlowVersionDetail> {
  assertFlowAccess(reader, workspaceId);
  assertFlowId(flowId);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new NotFound(FLOW_STORAGE_COPY.versionNotFound);
  }
  const { tenant } = reader;
  return span('flow.get_version', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [row] = await tx
        .select({
          ...versionColumns,
          definition: flowVersions.definition,
          liveVersion: flows.currentVersion,
        })
        .from(flowVersions)
        .innerJoin(flows, eq(flows.id, flowVersions.flowId))
        .where(
          and(
            eq(flowVersions.flowId, flowId),
            eq(flowVersions.workspaceId, workspaceId),
            eq(flowVersions.version, version),
          ),
        );
      if (!row) throw new NotFound(FLOW_STORAGE_COPY.versionNotFound);
      const { definition, liveVersion, ...rest } = row;
      return {
        ...toVersionSummary(rest, liveVersion),
        // Stored versions were validated at publish; parse anyway (CONVENTIONS §6).
        definition: flowDefinitionSchema.parse(definition),
      };
    }),
  );
}
