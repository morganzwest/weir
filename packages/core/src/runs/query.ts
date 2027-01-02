// Reading runs for the console's Runs and Run pages (SPEC FR-74, FR-78, prototype main-pages.md §5
// and §6, D-99, D-104, D-105): the newest-first list with status tabs, flow filter, search and the
// test toggle, capped tab counts, the flows offered in the filter, one run with its steps and what
// it waits for, and the ledger entries the run wrote. Every read runs in withTenant() for the
// caller's organisation and workspace (RLS, SEC-01) and needs `runs:read` (SPEC §2.1); the ledger
// card also needs `ledger:read`.

import { authorize } from '@weir/auth/authz';
import {
  isId,
  type RunId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  ACTIVE_RUN_STATUSES,
  likeContains,
  type NodeType,
  NotFound,
  parseDuration,
  RUN_COPY,
  RUN_COUNT_CAP,
  RUN_FLOW_OPTIONS_MAX,
  RUN_LEDGER_LIMIT,
  RUN_STATUS_TABS,
  RUN_TAB_STATUSES,
  type RunCursor,
  type RunListFilters,
  type RunListRequest,
  type RunStatus,
  type RunStatusTab,
  runListFiltersSchema,
  runListRequestSchema,
  type StepAgent,
  type StepLog,
  type StepStatus,
  stepAgentSchema,
  stepLogSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';

const {
  runs,
  steps,
  flows,
  events,
  ledgerEntries: le,
  agents,
  approvals,
  knowledgeChunks,
  knowledgeSources,
} = schema;

/** Who reads: the tenant context and role of the console request (D-88). */
export interface RunsReader {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
}

/** One row of the Runs table. */
export interface RunListItem {
  id: string;
  flowId: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: RunStatus;
  test: boolean;
  eventName: string;
  /** Lets the live list match step and approval messages to the row (D-196). */
  correlationId: string;
  /** Name of the step started last, or null before the first step. */
  lastStep: string | null;
  stepCount: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  costMicroPence: number;
}

export interface RunPage {
  /** Newest first. */
  items: RunListItem[];
  /** Matching rows after these, counted up to RUN_COUNT_CAP + 1 (more means "10,000+"). */
  remaining: number;
  /** Pass back as `cursor` for the next older page; null when this page is the last (D-196). */
  nextCursor: RunCursor | null;
}

export type RunCounts = Record<RunStatusTab, number>;

export interface RunFlowOption {
  id: string;
  name: string;
}

/** One step of the timeline and the step detail pane (SPEC §6.4, D-99). */
export interface RunStepView {
  id: string;
  nodeId: string;
  name: string;
  type: NodeType;
  status: StepStatus;
  /** Attempts made so far, across manual retries (D-104). */
  attempt: number;
  startedAt: string;
  endedAt: string | null;
  input: unknown;
  output: unknown;
  error: string | null;
  memoised: boolean;
  agent: StepAgent | null;
  /** Agent steps: what the Agent reasoning tab shows besides `agent` and `output` (D-125). */
  reasoning: StepReasoning | null;
  logs: StepLog[];
  /** When a retrying step tries again or a sleeping delay wakes. */
  resumeAt: string | null;
}

/** A chunk an agent step read, as the Agent reasoning tab lists it (prototype §6.4). */
export interface StepReasoningChunk {
  id: string;
  title: string;
  /** The chunk's text today, or null when it was removed or re-indexed since. */
  text: string | null;
  sourceName: string | null;
  score: number | null;
}

/** The agent step's node and agent, from the run's pinned definition (FR-70, D-125). */
export interface StepReasoning {
  agentId: string;
  /** The agent's name, or null when the agent no longer exists in this workspace. */
  agentName: string | null;
  instruction: string;
  decisions: string[];
  chunks: StepReasoningChunk[];
}

/** What a waiting run waits for (FR-73), for the run page's alert. */
export type RunWaiting =
  | {
      /** D-246: a Run flow or For each step waits for its child runs. */
      kind: 'children';
      stepName: string;
      since: string;
      /** Child runs of the step still active, and all of them. */
      active: number;
      total: number;
    }
  | {
      kind: 'approval';
      stepName: string;
      since: string;
      sla: string | null;
      /** The pending approval (T4.1, D-105), or null while it is being created. */
      approval: {
        id: string;
        title: string;
        role: string;
        slaDueAt: string;
        pastSla: boolean;
      } | null;
    }
  | {
      kind: 'wait';
      stepName: string;
      since: string;
      event: string;
      /** `correlationId`, or the data path that must match. */
      match: string;
      /** When the wait times out, or null when the timeout cannot be read. */
      timeoutAt: string | null;
    };

export interface RunDetail {
  id: string;
  flowId: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: RunStatus;
  test: boolean;
  replayOf: string | null;
  resumes: number;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  correlationId: string;
  eventId: string;
  eventName: string;
  tokens: number;
  costMicroPence: number;
  /** The flow today: replay pins its current published version (FR-75). */
  flow: { deleted: boolean; currentVersion: number | null };
  /** In start order. */
  steps: RunStepView[];
  /** The node a running run moves to next, when its step has not started yet. */
  next: { nodeId: string; name: string; type: NodeType } | null;
  waiting: RunWaiting | null;
  /** D-244: the run whose Run flow or For each step started this one. */
  parent: RunParentView | null;
  /** D-244: runs this run's steps started, oldest first (at most RUN_CHILDREN_LIMIT). */
  children: RunChildView[];
}

/** The run that started a child run, and the step that did (D-244). */
export interface RunParentView {
  runId: string;
  flowId: string;
  flowName: string;
  status: RunStatus;
  stepName: string | null;
  /** For each: the item's index. */
  item: number | null;
  /** True when the parent waits for this run (D-246). */
  waits: boolean;
}

/** A run that one of this run's steps started (D-244). */
export interface RunChildView {
  runId: string;
  flowId: string;
  flowName: string;
  status: RunStatus;
  test: boolean;
  stepName: string | null;
  attempt: number;
  item: number | null;
  waits: boolean;
  createdAt: string;
  endedAt: string | null;
  error: string | null;
}

/** Child runs listed on the run page; For each runs at most 100 per attempt (D-247). */
export const RUN_CHILDREN_LIMIT = 200;

/** One row of the run page's "Ledger entries" card. */
export interface RunLedgerItem {
  seq: number;
  ts: string;
  type: string;
  summary: string;
  hash: string;
  prevHash: string;
}

function readContext(reader: RunsReader): WorkspaceId {
  authorize(reader, 'runs:read');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

const spanAttributes = (reader: RunsReader) => ({
  orgId: reader.tenant.orgId,
  workspaceId: reader.workspace.id,
});

function invalid(issues: readonly { path: readonly PropertyKey[]; message: string }[]) {
  return new ValidationFailed(
    'The run list request is not valid.',
    issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message })),
  );
}

function assertRunId(id: string): asserts id is RunId {
  if (!isId('run', id)) throw new NotFound(RUN_COPY.notFound);
}

/** The workspace, the test toggle and the status tab. */
function baseConditions(workspaceId: WorkspaceId, test: boolean, tab: RunStatusTab): SQL[] {
  const conditions: SQL[] = [eq(runs.workspaceId, workspaceId)];
  if (!test) conditions.push(eq(runs.test, false));
  const statuses = RUN_TAB_STATUSES[tab];
  if (statuses) conditions.push(inArray(runs.status, [...statuses]));
  return conditions;
}

/** The base conditions plus the flow filter and the search. */
function filterConditions(workspaceId: WorkspaceId, filters: RunListFilters): SQL[] {
  const conditions = baseConditions(workspaceId, filters.test, filters.status);
  if (filters.flowId) conditions.push(eq(runs.flowId, filters.flowId as never));
  if (filters.q) {
    // Literal, case-insensitive substring across run ID, correlation and the trigger payload
    // (prototype main-pages.md §5). A bounded scan of one workspace, as on the Events page (D-93).
    const pattern = likeContains(filters.q);
    conditions.push(sql`(
      ${runs.id} ilike ${pattern} escape '\\'
      or ${runs.correlationId} ilike ${pattern} escape '\\'
      or exists (select 1 from ${events} e where e.id = ${runs.eventId}
        and e.data::text ilike ${pattern} escape '\\')
    )`);
  }
  return conditions;
}

/** Counts runs matching `where`, stopping at RUN_COUNT_CAP + 1. */
async function cappedCount(tx: Tx, where: SQL | undefined): Promise<number> {
  const result = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from (
      select 1 from ${runs} where ${where ?? sql`true`} limit ${RUN_COUNT_CAP + 1}
    ) matching`);
  return result.rows[0]?.n ?? 0;
}

/**
 * The newest `limit` runs matching the filters, or with `cursor` the next `limit` older than it
 * (FR-74, prototype §5, D-196): each page costs the same however deep the person has paged.
 */
export async function listRuns(reader: RunsReader, input: RunListRequest): Promise<RunPage> {
  const workspaceId = readContext(reader);
  const parsed = runListRequestSchema.safeParse(input);
  if (!parsed.success) throw invalid(parsed.error.issues);
  const { filters, limit, cursor } = parsed.data;

  return span('runs.list', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const where = and(...filterConditions(workspaceId, filters));
      const olderThan = (at: RunCursor) =>
        sql`(${runs.createdAt}, ${runs.id}) < (${at.createdAt}::timestamptz, ${at.id})`;
      const rows = await tx
        .select({
          id: runs.id,
          flowId: runs.flowId,
          flowName: flows.name,
          flowVersion: runs.flowVersion,
          draftRevision: runs.draftRevision,
          status: runs.status,
          test: runs.test,
          eventName: events.name,
          correlationId: runs.correlationId,
          lastStep: sql<string | null>`(select s.name from ${steps} s where s.run_id = "runs"."id"
            order by s.started_at desc, s.id desc limit 1)`,
          stepCount: sql<number>`(select count(*)::int from ${steps} s where s.run_id = "runs"."id")`,
          createdAt: runs.createdAt,
          startedAt: runs.startedAt,
          endedAt: runs.endedAt,
          costMicroPence: runs.costMicroPence,
        })
        .from(runs)
        .innerJoin(flows, eq(flows.id, runs.flowId))
        .innerJoin(events, eq(events.id, runs.eventId))
        .where(cursor ? and(where, olderThan(cursor)) : where)
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(limit);
      const last = rows.at(-1);
      const lastCursor = last ? { createdAt: last.createdAt, id: last.id } : null;
      const remaining =
        rows.length < limit || !lastCursor
          ? 0
          : await cappedCount(tx, and(where, olderThan(lastCursor)));
      return {
        items: rows.map((row) => ({ ...row, stepCount: Number(row.stepCount) })),
        remaining,
        nextCursor: remaining > 0 ? lastCursor : null,
      };
    }),
  );
}

/**
 * The newest test run of one flow, or null (D-153 sample values). Test runs only, so a busy flow's
 * production runs never hide the builder's own test runs (Phase 5+6 review).
 */
export async function latestTestRunId(reader: RunsReader, flowId: string): Promise<RunId | null> {
  const workspaceId = readContext(reader);
  if (!isId('flw', flowId)) return null;
  return span('runs.latestTest', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const [row] = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, workspaceId),
            eq(runs.flowId, flowId as never),
            eq(runs.test, true),
          ),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1);
      return (row?.id as RunId | undefined) ?? null;
    }),
  );
}

/** What an HTTP or record step of a test run really got back from the other system. */
interface TestResponse {
  nodeId: string;
  type: NodeType;
  output: unknown;
}

/**
 * The newest real output of each HTTP and record step in the flow's test runs (ADR 0009): offered as
 * the step's sample response. Simulated outputs are left out. Test runs only, like the sample values:
 * production answers may hold personal data nobody meant to keep in a flow.
 */
export async function latestTestResponses(
  reader: RunsReader,
  flowId: string,
): Promise<TestResponse[]> {
  const workspaceId = readContext(reader);
  if (!isId('flw', flowId)) return [];
  return span('runs.latestTestResponses', spanAttributes(reader), () =>
    withTenant(reader.tenant, (tx) =>
      tx
        .selectDistinctOn([steps.nodeId], {
          nodeId: steps.nodeId,
          type: steps.type,
          output: steps.output,
        })
        .from(steps)
        .innerJoin(runs, eq(runs.id, steps.runId))
        .where(
          and(
            eq(runs.workspaceId, workspaceId),
            eq(runs.flowId, flowId as never),
            eq(runs.test, true),
            inArray(steps.type, ['http', 'record']),
            eq(steps.status, 'completed'),
            sql`${steps.output}->>'dryRun' is distinct from 'true'`,
          ),
        )
        .orderBy(asc(steps.nodeId), desc(steps.startedAt), desc(steps.id)),
    ),
  );
}

/**
 * Status tab counts (prototype: they follow the "Include test runs" toggle, not the other
 * filters), each capped at RUN_COUNT_CAP + 1.
 */
export async function countRuns(
  reader: RunsReader,
  options: { test: boolean },
): Promise<RunCounts> {
  const workspaceId = readContext(reader);
  const test = runListFiltersSchema.shape.test.parse(options.test);
  return span('runs.count', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const counts = {} as RunCounts;
      for (const tab of RUN_STATUS_TABS) {
        counts[tab] = await cappedCount(tx, and(...baseConditions(workspaceId, test, tab)));
      }
      return counts;
    }),
  );
}

/**
 * Runs running or waiting in the workspace, test runs included (the Overview "Active runs" KPI):
 * the sidebar Runs badge. Uses the partial `runs_active_idx`.
 */
export async function countActiveRuns(reader: RunsReader): Promise<number> {
  const workspaceId = readContext(reader);
  return span('runs.count_active', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const [row] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(runs)
        .where(
          and(eq(runs.workspaceId, workspaceId), sql`${runs.status} in ('running', 'waiting')`),
        );
      return row?.n ?? 0;
    }),
  );
}

/** How far back the shell's "failed" marker on Runs looks (D-354). */
export const FAILED_RUNS_WINDOW_HOURS = 24;

/**
 * Production runs (test runs left out) that failed in the last 24 hours, capped at 100: the "n
 * failed" marker after Runs in the side panel (D-354). Uses `runs_workspace_ended_idx`.
 */
export async function countRecentFailedRuns(reader: RunsReader): Promise<number> {
  const workspaceId = readContext(reader);
  return span('runs.count_recent_failed', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const recent = tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, workspaceId),
            eq(runs.status, 'failed'),
            eq(runs.test, false),
            sql`${runs.endedAt} >= now() - make_interval(hours => ${FAILED_RUNS_WINDOW_HOURS})`,
          ),
        )
        .limit(100)
        .as('recent');
      const [row] = await tx.select({ n: sql<number>`count(*)::int` }).from(recent);
      return row?.n ?? 0;
    }),
  );
}

/** True when the workspace has any run at all (empty state "No runs yet" vs "No runs match"). */
export async function workspaceHasRuns(reader: RunsReader): Promise<boolean> {
  const workspaceId = readContext(reader);
  return withTenant(reader.tenant, async (tx) => {
    const [row] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.workspaceId, workspaceId))
      .limit(1);
    return row !== undefined;
  });
}

/** Flows of the Flow filter: those not deleted, by name (prototype "All flows" + ws flows). */
export async function listRunFlowOptions(reader: RunsReader): Promise<RunFlowOption[]> {
  const workspaceId = readContext(reader);
  return span('runs.flow_options', spanAttributes(reader), () =>
    withTenant(reader.tenant, (tx) =>
      tx
        .select({ id: flows.id, name: flows.name })
        .from(flows)
        .where(and(eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)))
        .orderBy(asc(flows.name), asc(flows.id))
        .limit(RUN_FLOW_OPTIONS_MAX),
    ),
  );
}

interface SnapshotNode {
  id: string;
  name: string;
  type: NodeType;
  cfg: Record<string, unknown>;
}

/** The snapshot's nodes, read leniently: the page must open even for an odd snapshot. */
function snapshotNodes(snapshot: unknown): SnapshotNode[] {
  const nodes = (snapshot as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.flatMap((node) => {
    if (typeof node !== 'object' || node === null) return [];
    const { id, name, type, cfg } = node as Record<string, unknown>;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof type !== 'string') return [];
    const config = typeof cfg === 'object' && cfg !== null ? (cfg as Record<string, unknown>) : {};
    return [{ id, name, type: type as NodeType, cfg: config }];
  });
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

function waitingFor(
  waitFor: Record<string, unknown> | null,
  nodes: SnapshotNode[],
  stepsByNode: Map<string, RunStepView>,
): RunWaiting | null {
  if (!waitFor) return null;
  const node = nodes.find((n) => n.id === waitFor.nodeId);
  const since = text(waitFor.since) ?? stepsByNode.get(String(waitFor.nodeId))?.startedAt;
  if (!node || !since) return null;
  const stepName = stepsByNode.get(node.id)?.name ?? node.name;
  if (waitFor.kind === 'approval' && node.type === 'approval') {
    return { kind: 'approval', stepName, since, sla: text(node.cfg.sla), approval: null };
  }
  if (waitFor.kind === 'children') {
    // D-246: the counts are filled in by withChildCounts.
    return { kind: 'children', stepName, since, active: 0, total: 0 };
  }
  if (waitFor.kind === 'wait' && node.type === 'wait') {
    const timeout = parseDuration(text(node.cfg.timeout) ?? '');
    return {
      kind: 'wait',
      stepName,
      since,
      event: text(node.cfg.event) ?? '',
      match: text(node.cfg.match) ?? 'correlationId',
      timeoutAt: timeout.ok
        ? new Date(Date.parse(since) + timeout.duration.ms).toISOString()
        : null,
    };
  }
  return null;
}

function toStepView(row: typeof steps.$inferSelect): RunStepView {
  const logs = stepLogSchema.array().safeParse(row.logs);
  const agent = row.agent ? stepAgentSchema.safeParse(row.agent) : null;
  return {
    id: row.id,
    nodeId: row.nodeId,
    name: row.name,
    type: row.type,
    status: row.status,
    attempt: row.attempt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    input: row.input ?? null,
    output: row.output ?? null,
    error: row.error,
    memoised: row.memoised,
    agent: agent?.success ? agent.data : null,
    reasoning: null,
    logs: logs.success ? logs.data : [],
    resumeAt: row.resumeAt,
  };
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];

/**
 * Adds the Agent reasoning of agent steps (prototype §6.4, D-125): the node's agent, instruction
 * and decisions from the pinned snapshot, the agent's name, and the retrieved chunks with their
 * text today (null when removed since) and source name, all read in the caller's workspace.
 */
async function withReasoning(
  tx: Tx,
  workspaceId: WorkspaceId,
  views: RunStepView[],
  nodes: SnapshotNode[],
): Promise<RunStepView[]> {
  const agentSteps = views.filter((v) => v.type === 'agent');
  if (agentSteps.length === 0) return views;
  const cfgOf = (nodeId: string) => nodes.find((n) => n.id === nodeId)?.cfg ?? {};
  const agentIds = [
    ...new Set(
      agentSteps.flatMap((v) => {
        const id = v.agent?.agentId ?? text(cfgOf(v.nodeId).agentId);
        return id ? [id] : [];
      }),
    ),
  ];
  const chunkIds = [
    ...new Set(
      agentSteps.flatMap(
        (v) => v.agent?.retrieved?.map((c) => c.id) ?? v.agent?.retrievedChunkIds ?? [],
      ),
    ),
  ];
  const names = new Map(
    agentIds.length === 0
      ? []
      : (
          await tx
            .select({ id: agents.id, name: agents.name })
            .from(agents)
            .where(
              and(eq(agents.workspaceId, workspaceId), inArray(agents.id, agentIds as never[])),
            )
        ).map((a) => [a.id as string, a.name]),
  );
  const chunks = new Map(
    chunkIds.length === 0
      ? []
      : (
          await tx
            .select({
              id: knowledgeChunks.id,
              title: knowledgeChunks.title,
              text: knowledgeChunks.text,
              sourceName: knowledgeSources.name,
            })
            .from(knowledgeChunks)
            .innerJoin(knowledgeSources, eq(knowledgeSources.id, knowledgeChunks.sourceId))
            .where(
              and(
                eq(knowledgeChunks.workspaceId, workspaceId),
                inArray(knowledgeChunks.id, chunkIds as never[]),
                isNull(knowledgeSources.deletedAt),
              ),
            )
        ).map((c) => [c.id as string, c]),
  );
  return views.map((view) => {
    if (view.type !== 'agent') return view;
    const cfg = cfgOf(view.nodeId);
    const agentId = view.agent?.agentId ?? text(cfg.agentId) ?? '';
    const retrieved =
      view.agent?.retrieved ??
      (view.agent?.retrievedChunkIds ?? []).map((id) => ({ id, title: '', score: null }));
    return {
      ...view,
      reasoning: {
        agentId,
        agentName: names.get(agentId) ?? null,
        instruction: text(cfg.instruction) ?? '',
        decisions: strings(cfg.decisions),
        chunks: retrieved.map((r) => {
          const found = chunks.get(r.id);
          return {
            id: r.id,
            title: found?.title ?? r.title,
            text: found?.text ?? null,
            sourceName: found?.sourceName ?? null,
            score: r.score,
          };
        }),
      },
    };
  });
}

/** One run with its steps (FR-78), or NotFound (also for malformed and foreign IDs). */
export async function getRun(reader: RunsReader, id: string): Promise<RunDetail> {
  const workspaceId = readContext(reader);
  assertRunId(id);
  return span('runs.get', { ...spanAttributes(reader), runId: id }, () =>
    withTenant(reader.tenant, async (tx) => {
      const [row] = await tx
        .select({
          run: runs,
          flowName: flows.name,
          flowDeletedAt: flows.deletedAt,
          flowCurrentVersion: flows.currentVersion,
          eventName: events.name,
        })
        .from(runs)
        .innerJoin(flows, eq(flows.id, runs.flowId))
        .innerJoin(events, eq(events.id, runs.eventId))
        .where(and(eq(runs.workspaceId, workspaceId), eq(runs.id, id)))
        .limit(1);
      if (!row) throw new NotFound(RUN_COPY.notFound);
      const { run } = row;
      const stepRows = await tx
        .select()
        .from(steps)
        .where(eq(steps.runId, id))
        .orderBy(asc(steps.startedAt), asc(steps.id));
      const nodes = snapshotNodes(run.snapshot);
      const stepViews = await withReasoning(tx, workspaceId, stepRows.map(toStepView), nodes);
      const byNode = new Map(stepViews.map((step) => [step.nodeId, step]));

      // A running run whose cursor node has no step yet is about to start it (prototype "Next").
      const cursorNode = run.cursor ? nodes.find((n) => n.id === run.cursor) : undefined;
      const next =
        run.status === 'running' &&
        cursorNode &&
        cursorNode.type !== 'trigger' &&
        !byNode.has(cursorNode.id)
          ? { nodeId: cursorNode.id, name: cursorNode.name, type: cursorNode.type }
          : null;

      const parent = run.parentRunId ? await parentOf(tx, workspaceId, run) : null;
      const children = await childrenOf(tx, workspaceId, id);
      const waitingView =
        run.status === 'waiting'
          ? await withPendingApproval(tx, id, waitingFor(run.waitFor, nodes, byNode))
          : null;

      return {
        id: run.id,
        flowId: run.flowId,
        flowName: row.flowName,
        flowVersion: run.flowVersion,
        draftRevision: run.draftRevision,
        status: run.status,
        test: run.test,
        replayOf: run.replayOf,
        resumes: run.resumes,
        error: run.error,
        createdAt: run.createdAt,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        correlationId: run.correlationId,
        eventId: run.eventId,
        eventName: row.eventName,
        tokens: run.tokens,
        costMicroPence: run.costMicroPence,
        flow: { deleted: row.flowDeletedAt !== null, currentVersion: row.flowCurrentVersion },
        steps: stepViews,
        next,
        waiting: withChildCounts(waitingView, run.waitFor, children),
        parent,
        children: children.map(({ stepId: _stepId, ...child }) => child),
      };
    }),
  );
}

/** The run that started `run` and its step (D-244); null when it is not readable any more. */
async function parentOf(
  tx: Tx,
  workspaceId: WorkspaceId,
  run: typeof runs.$inferSelect,
): Promise<RunParentView | null> {
  if (!run.parentRunId) return null;
  const [row] = await tx
    .select({
      runId: runs.id,
      flowId: runs.flowId,
      flowName: flows.name,
      status: runs.status,
    })
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.id, run.parentRunId)))
    .limit(1);
  if (!row) return null;
  const [step] = run.parentStepId
    ? await tx
        .select({ name: steps.name })
        .from(steps)
        .where(eq(steps.id, run.parentStepId))
        .limit(1)
    : [];
  return {
    ...row,
    stepName: step?.name ?? null,
    item: run.parentItem,
    waits: run.parentWaits,
  };
}

type ChildRow = RunChildView & { stepId: string | null };

/** Runs started by the steps of run `id` (D-244), oldest first. */
async function childrenOf(tx: Tx, workspaceId: WorkspaceId, id: RunId): Promise<ChildRow[]> {
  const rows = await tx
    .select({
      runId: runs.id,
      flowId: runs.flowId,
      flowName: flows.name,
      status: runs.status,
      test: runs.test,
      stepName: steps.name,
      stepId: runs.parentStepId,
      attempt: runs.parentAttempt,
      item: runs.parentItem,
      waits: runs.parentWaits,
      createdAt: runs.createdAt,
      endedAt: runs.endedAt,
      error: runs.error,
    })
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .leftJoin(steps, eq(steps.id, runs.parentStepId))
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.parentRunId, id)))
    .orderBy(asc(runs.createdAt), asc(runs.id))
    .limit(RUN_CHILDREN_LIMIT);
  return rows.map((row) => ({
    ...row,
    stepName: row.stepName ?? null,
    attempt: row.attempt ?? 1,
  }));
}

/**
 * Counts of the parked step's children for a `children` wait (D-246): per item, the newest child,
 * as the step itself reads them.
 */
function withChildCounts(
  waiting: RunWaiting | null,
  waitFor: Record<string, unknown> | null,
  children: readonly ChildRow[],
): RunWaiting | null {
  if (waiting?.kind !== 'children') return waiting;
  const stepId = text(waitFor?.stepId);
  const latest = new Map<string, ChildRow>();
  for (const child of children) {
    if (!child.waits || child.stepId !== stepId) continue;
    const key = String(child.item ?? '');
    const seen = latest.get(key);
    if (!seen || child.attempt >= seen.attempt) latest.set(key, child);
  }
  const current = [...latest.values()];
  const active = current.filter((c) => isActive(c.status)).length;
  return { ...waiting, active, total: current.length };
}

const isActive = (status: string) => (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/** Adds the run's pending approval to an approval wait (the alert's title, D-105, D-132). */
async function withPendingApproval(
  tx: Tx,
  runId: RunId,
  waiting: RunWaiting | null,
): Promise<RunWaiting | null> {
  if (waiting?.kind !== 'approval') return waiting;
  const [approval] = await tx
    .select({
      id: approvals.id,
      title: approvals.title,
      role: approvals.role,
      slaDueAt: approvals.slaDueAt,
      slaBreachedAt: approvals.slaBreachedAt,
    })
    .from(approvals)
    .where(and(eq(approvals.runId, runId), eq(approvals.status, 'pending')))
    .limit(1);
  if (!approval) return waiting;
  return {
    ...waiting,
    approval: {
      id: approval.id,
      title: approval.title,
      role: approval.role,
      slaDueAt: approval.slaDueAt,
      pastSla: approval.slaBreachedAt !== null,
    },
  };
}

/**
 * The newest RUN_LEDGER_LIMIT ledger entries whose subject is the run, one of its steps or one of
 * its approvals (prototype §6.5), found through the run's correlation.
 */
export async function listRunLedger(reader: RunsReader, id: string): Promise<RunLedgerItem[]> {
  const workspaceId = readContext(reader);
  authorize(reader, 'ledger:read');
  assertRunId(id);
  return span('runs.ledger', { ...spanAttributes(reader), runId: id }, () =>
    withTenant(reader.tenant, async (tx) => {
      const [run] = await tx
        .select({ correlationId: runs.correlationId })
        .from(runs)
        .where(and(eq(runs.workspaceId, workspaceId), eq(runs.id, id)))
        .limit(1);
      if (!run) throw new NotFound(RUN_COPY.notFound);
      const rows = await tx
        .select({
          seq: le.seq,
          ts: sql<string>`to_char(${le.ts} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
          type: le.type,
          summary: le.summary,
          hash: le.hash,
          prevHash: le.prevHash,
        })
        .from(le)
        .where(
          and(
            eq(le.workspaceId, workspaceId),
            eq(le.correlationId, run.correlationId),
            sql`(${le.subject}->>'id' = ${id} or ${le.subject}->>'id' in (
              select s.id from ${steps} s where s.run_id = ${id}
              union all select a.id from ${approvals} a where a.run_id = ${id}))`,
          ),
        )
        .orderBy(desc(le.seq))
        .limit(RUN_LEDGER_LIMIT);
      return rows.map((r) => ({ ...r, seq: Number(r.seq) }));
    }),
  );
}
