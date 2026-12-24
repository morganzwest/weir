// What the Flows list and the builder's dialogs show besides the stored flow (prototype
// build-pages §2, §3.9, §3.10; FR-66, FR-68, FR-69; D-152): non-test runs in the last 24 hours with
// the share that succeeded, runs in flight (publish and delete copy), and the version history
// with publisher names and run counts. Every read goes through withTenant() (golden rule 1).

import { type FlowId, flowVersions, schema, type Tx, type WorkspaceId, withTenant } from '@weir/db';
import {
  ACTIVE_RUN_STATUSES,
  FLOW_STORAGE_COPY,
  type FlowList,
  type FlowSummary,
  type FlowVersionSummary,
  type ListFlowsInput,
  NotFound,
  type RunStatus,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, gte, inArray, isNull, ne, sql } from 'drizzle-orm';
import { assertFlowAccess, assertFlowId, type FlowActor } from './access';
import { loadFlowList, toVersionSummary } from './query';

const { flows, members, runs, steps, users } = schema;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const RECENT_RUNS = 5;

/** Run figures of one flow (build-pages §2 table). */
export interface FlowRunStats {
  /** Non-test runs created in the last 24 hours. */
  runs24h: number;
  /** Non-test runs queued, running or waiting now. */
  active: number;
  /**
   * Completed or rejected out of finished non-test runs (completed, failed, rejected) created in
   * the last 24 hours; null when none finished. Cancelled runs are left out (D-113).
   */
  successRate: number | null;
}

/** One row of the Flows list. */
export interface FlowListRow extends FlowSummary {
  stats: FlowRunStats;
  /** Name of who published the live version, or null (draft, or no longer a member). */
  publishedByName: string | null;
}

export interface FlowListRows extends Omit<FlowList, 'flows'> {
  flows: FlowListRow[];
}

/** One row of the version history sheet (FR-68). */
export interface FlowVersionRow extends FlowVersionSummary {
  publishedByName: string | null;
  /** Runs pinned to this version, test runs included. */
  runs: number;
}

export interface FlowRunsDeps {
  now?: () => Date;
}

const EMPTY_STATS: FlowRunStats = { runs24h: 0, active: 0, successRate: null };

/** Publisher names for these user IDs, limited to members of the caller's organisation (RLS). */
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

async function runStats(
  tx: Tx,
  workspaceId: WorkspaceId,
  flowIds: readonly FlowId[],
  since: string,
): Promise<Map<string, FlowRunStats>> {
  if (flowIds.length === 0) return new Map();
  const active = sql.join(
    ACTIVE_RUN_STATUSES.map((s) => sql`${s}`),
    sql`, `,
  );
  const recent = sql`${runs.createdAt} >= ${since}`;
  const rows = await tx
    .select({
      flowId: runs.flowId,
      runs24h: sql<number>`count(*) filter (where ${recent})::int`,
      active: sql<number>`count(*) filter (where ${runs.status} in (${active}))::int`,
      succeeded: sql<number>`count(*) filter (where ${recent} and ${runs.status} in ('completed', 'rejected'))::int`,
      finished: sql<number>`count(*) filter (where ${recent} and ${runs.status} in ('completed', 'rejected', 'failed'))::int`,
    })
    .from(runs)
    .where(
      and(
        eq(runs.workspaceId, workspaceId),
        inArray(runs.flowId, [...flowIds]),
        eq(runs.test, false),
        sql`(${recent} or ${runs.status} in (${active}))`,
      ),
    )
    .groupBy(runs.flowId);
  return new Map(
    rows.map((row) => [
      row.flowId,
      {
        runs24h: row.runs24h,
        active: row.active,
        successRate: row.finished > 0 ? row.succeeded / row.finished : null,
      },
    ]),
  );
}

/** The Flows list with run figures and publisher names (build-pages §2), in one transaction. */
export async function listFlowRows(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  input: ListFlowsInput = {},
  deps: FlowRunsDeps = {},
): Promise<FlowListRows> {
  assertFlowAccess(reader, workspaceId);
  const since = new Date((deps.now ?? (() => new Date()))().getTime() - DAY_MS).toISOString();
  const { tenant } = reader;
  return span('flow.list_rows', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const list = await loadFlowList(tx, workspaceId, input);
      const stats = await runStats(
        tx,
        workspaceId,
        list.flows.map((f) => f.id as FlowId),
        since,
      );
      const names = await memberNames(
        tx,
        list.flows.flatMap((f) => (f.publishedBy ? [f.publishedBy] : [])),
      );
      return {
        counts: list.counts,
        flows: list.flows.map((flow) => ({
          ...flow,
          stats: stats.get(flow.id) ?? EMPTY_STATS,
          publishedByName: flow.publishedBy ? (names.get(flow.publishedBy) ?? null) : null,
        })),
      };
    }),
  );
}

/** One of the flow's latest runs (builder flow panel, build-pages §3.5). */
export interface FlowRecentRun {
  id: string;
  status: RunStatus;
  test: boolean;
  createdAt: string;
}

/** Step traffic at one node over the last hour (live traffic overlay, build-pages §3.4). */
export interface FlowNodeTraffic {
  /** Step executions (attempts included), test runs included. */
  executions: number;
  failed: number;
  /** Runs queued, running or waiting at this node now. */
  here: number;
}

/** What the builder shows about the flow's runs: the flow panel and the live traffic overlay. */
export interface FlowActivity {
  stats: FlowRunStats;
  recent: FlowRecentRun[];
  traffic: Record<string, FlowNodeTraffic>;
  /**
   * Connections a running run is crossing: from the last step it completed (null: the trigger)
   * to the step it is at now.
   */
  hotEdges: { from: string | null; to: string }[];
}

/**
 * The builder's run figures for one flow (build-pages §3.4, §3.5): the list's 24-hour stats, the
 * five latest runs (test runs included), per-node step counts over the last hour and where active
 * runs are now. IDs, statuses and counts only. One transaction.
 */
export async function getFlowActivity(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
  deps: FlowRunsDeps = {},
): Promise<FlowActivity> {
  assertFlowAccess(reader, workspaceId);
  assertFlowId(flowId);
  const now = (deps.now ?? (() => new Date()))().getTime();
  const day = new Date(now - DAY_MS).toISOString();
  const hour = new Date(now - HOUR_MS).toISOString();
  const { tenant } = reader;
  return span('flow.activity', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [flow] = await tx
        .select({ id: flows.id })
        .from(flows)
        .where(
          and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)),
        );
      if (!flow) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      const ofFlow = and(eq(runs.workspaceId, workspaceId), eq(runs.flowId, flowId));
      const stats = await runStats(tx, workspaceId, [flowId], day);
      const recent = await tx
        .select({ id: runs.id, status: runs.status, test: runs.test, createdAt: runs.createdAt })
        .from(runs)
        .where(ofFlow)
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(RECENT_RUNS);
      const executed = await tx
        .select({
          nodeId: steps.nodeId,
          executions: sql<number>`count(*)::int`,
          failed: sql<number>`count(*) filter (where ${steps.status} = 'failed')::int`,
        })
        .from(steps)
        .innerJoin(runs, eq(runs.id, steps.runId))
        .where(and(ofFlow, gte(steps.createdAt, hour)))
        .groupBy(steps.nodeId);
      const at = await tx
        .select({ nodeId: runs.cursor, n: sql<number>`count(*)::int` })
        .from(runs)
        .where(and(ofFlow, inArray(runs.status, [...ACTIVE_RUN_STATUSES])))
        .groupBy(runs.cursor);
      const running = await tx
        .select({ id: runs.id, cursor: runs.cursor })
        .from(runs)
        .where(and(ofFlow, eq(runs.status, 'running')));
      const cursors = new Map(running.flatMap((r) => (r.cursor ? [[r.id, r.cursor]] : [])));
      const lastDone =
        cursors.size === 0
          ? []
          : await tx
              .selectDistinctOn([steps.runId], { runId: steps.runId, nodeId: steps.nodeId })
              .from(steps)
              .innerJoin(runs, eq(runs.id, steps.runId))
              .where(
                and(
                  ofFlow,
                  eq(runs.status, 'running'),
                  eq(steps.status, 'completed'),
                  ne(steps.nodeId, sql`coalesce(${runs.cursor}, '')`),
                ),
              )
              .orderBy(steps.runId, desc(steps.createdAt));
      const fromOf = new Map(lastDone.map((row) => [row.runId as string, row.nodeId]));

      const traffic: Record<string, FlowNodeTraffic> = {};
      const entry = (nodeId: string) => {
        traffic[nodeId] ??= { executions: 0, failed: 0, here: 0 };
        return traffic[nodeId];
      };
      for (const row of executed) {
        const t = entry(row.nodeId);
        t.executions = row.executions;
        t.failed = row.failed;
      }
      for (const row of at) if (row.nodeId) entry(row.nodeId).here = row.n;
      const hot = new Map<string, { from: string | null; to: string }>();
      for (const [runId, to] of cursors) {
        const from = fromOf.get(runId) ?? null;
        hot.set(`${from ?? ''}>${to}`, { from, to });
      }
      return {
        stats: stats.get(flowId) ?? EMPTY_STATS,
        recent: recent.map((r) => ({ ...r, id: r.id as string })),
        traffic,
        hotEdges: [...hot.values()],
      };
    }),
  );
}

/** Non-test runs of the flow queued, running or waiting now (publish and delete dialogs). */
export async function countActiveFlowRuns(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<number> {
  assertFlowAccess(reader, workspaceId);
  assertFlowId(flowId);
  const { tenant } = reader;
  return withTenant(tenant, async (tx) => {
    // D-177: another tenant's (or an unknown) flow is not found, not "0 active runs".
    const [flow] = await tx
      .select({ id: flows.id })
      .from(flows)
      .where(and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId)));
    if (!flow) throw new NotFound(FLOW_STORAGE_COPY.notFound);
    const [row] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, workspaceId),
          eq(runs.flowId, flowId),
          eq(runs.test, false),
          inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        ),
      );
    return row?.n ?? 0;
  });
}

/** Version history, newest first, with publisher names and run counts (FR-68). */
export async function listFlowVersionRows(
  reader: FlowActor,
  workspaceId: WorkspaceId,
  flowId: string,
): Promise<FlowVersionRow[]> {
  assertFlowAccess(reader, workspaceId);
  assertFlowId(flowId);
  const { tenant } = reader;
  return span('flow.list_version_rows', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [flow] = await tx
        .select({ currentVersion: flows.currentVersion })
        .from(flows)
        .where(
          and(eq(flows.id, flowId), eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)),
        );
      if (!flow) throw new NotFound(FLOW_STORAGE_COPY.notFound);
      const rows = await tx
        .select({
          flowId: flowVersions.flowId,
          version: flowVersions.version,
          note: flowVersions.note,
          definitionHash: flowVersions.definitionHash,
          publishedBy: flowVersions.publishedBy,
          createdAt: flowVersions.createdAt,
        })
        .from(flowVersions)
        .where(eq(flowVersions.flowId, flowId))
        .orderBy(desc(flowVersions.version));
      const counts = await tx
        .select({ version: runs.flowVersion, n: sql<number>`count(*)::int` })
        .from(runs)
        .where(and(eq(runs.workspaceId, workspaceId), eq(runs.flowId, flowId)))
        .groupBy(runs.flowVersion);
      const byVersion = new Map(counts.map((c) => [c.version, c.n]));
      const names = await memberNames(
        tx,
        rows.flatMap((r) => (r.publishedBy ? [r.publishedBy] : [])),
      );
      return rows.map((row) => ({
        ...toVersionSummary(row, flow.currentVersion),
        publishedByName: row.publishedBy ? (names.get(row.publishedBy) ?? null) : null,
        runs: byVersion.get(row.version) ?? 0,
      }));
    }),
  );
}
