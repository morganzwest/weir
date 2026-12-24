// Reading the Overview dashboard's widgets (D-312, SPEC FR-05): runs over a time range by outcome
// with the success rate and durations, flow health, the 7 x 24 runs heat strip, gateway traffic by
// source and block reason, and the workspace's health (integrations, knowledge sync, the ledger,
// open hand-offs, guardrail interventions, the agent leaderboard with spend against budget and,
// when decision agents are set up, Jev's decisions). Each part is one withTenant() transaction
// (RLS, SEC-01) of aggregate queries over bounded index ranges; buckets are hours or days in the
// organisation's time zone (D-120). Reads need `runs:read` (every role).

import { authorize } from '@weir/auth/authz';
import { type AgentId, agentSpendToday, type Tx, type WorkspaceId, withTenant } from '@weir/db';
import { NotFound } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { type SQL, sql } from 'drizzle-orm';
import type { RunsReader } from '../runs/query';
import { orgTimeZone } from '../settings/spend';
import type { OverviewDeps } from './query';
import {
  busiestIndex,
  CONFIDENCE_BINS,
  confidenceHistogram,
  type FlowHealthStatus,
  flowHealthStatus,
  type IntegrationHealth,
  type IntegrationKind,
  integrationHealth,
  type KnowledgeHealth,
  knowledgeHealth,
  mean,
  type OverviewRange,
  sortFlowHealth,
  sortIntegrations,
  successShare,
} from './shape';

const MINUTE = 60_000;
/** Flow health rows listed. */
export const OVERVIEW_FLOW_ROWS = 12;
/** Live activity entries listed. */
export const OVERVIEW_FEED_ROWS = 8;
/** Jev decisions read for the histogram (the newest in the range). */
const JEV_SAMPLE = 2_000;

/** One bucket of the range: an hour (today, 24 hours) or a day (7 days) in the org's zone. */
export interface OverviewBucket {
  /** Start of the bucket, ISO (UTC). */
  at: string;
  /** `14:00` or `Thu 03`, in the organisation's time zone. */
  label: string;
  /** Starts after now (the rest of today). */
  future: boolean;
}

export interface OverviewRunBucket extends OverviewBucket {
  /** Non-test runs created in the bucket, by outcome now. */
  succeeded: number;
  failed: number;
  /** Queued, running or waiting. */
  inFlight: number;
  cancelled: number;
  /** D-69 share of finished runs, or null when none finished. */
  successRate: number | null;
  /** p95 run duration of the bucket's finished runs, ms, or null. */
  p95Ms: number | null;
  /** Approvals created in the bucket. */
  approvals: number;
}

export interface OverviewFlowHealth {
  id: string;
  name: string;
  /** The flow's own status: draft, active or paused. */
  flowStatus: string;
  status: FlowHealthStatus;
  runs: number;
  succeeded: number;
  failed: number;
  waiting: number;
  finishedHour: number;
  failedHour: number;
  successRate: number | null;
  p95Ms: number | null;
  /** The step that failed most in the range, with its latest error (shortened). */
  failingStep: { name: string; error: string; count: number } | null;
}

export interface OverviewHeat {
  /** Oldest first; the last is today. */
  days: string[];
  /** `counts[day][hour]`: non-test runs created, hours in the organisation's time zone. */
  counts: number[][];
}

/** Runs over the range: refreshed on the `runs` topic. */
export interface OverviewRuns {
  now: string;
  range: OverviewRange;
  timeZone: string;
  /** `hour` or `day`. */
  unit: 'hour' | 'day';
  buckets: OverviewRunBucket[];
  /** The bucket now falls in. */
  nowIndex: number;
  totals: {
    runs: number;
    succeeded: number;
    failed: number;
    inFlight: number;
    cancelled: number;
    successRate: number | null;
    p50Ms: number | null;
    p95Ms: number | null;
    /** Step attempts after the first. */
    retriedSteps: number;
    /** Runs whose triggering event came from an agent. */
    startedByAgents: number;
    /** Index of the busiest bucket, or null with no runs. */
    busiest: number | null;
  };
  flows: OverviewFlowHealth[];
  heat: OverviewHeat;
}

/** Gateway traffic over the range: refreshed on the `events` topic. */
export interface OverviewEvents {
  now: string;
  range: OverviewRange;
  /** Non-test events in the range. */
  received: number;
  accepted: number;
  blocked: number;
  /** By `source.kind`, largest first. */
  bySource: { kind: string; count: number }[];
  /** Blocked events by the gateway check that failed, largest first. */
  blockedByReason: { check: string; count: number }[];
}

export interface OverviewIntegration {
  id: string;
  kind: IntegrationKind;
  name: string;
  /** The stored status (`connected`, `failed`, `active`, `paused`, `untested`...). */
  status: string;
  health: IntegrationHealth;
  updatedAt: string;
}

export interface OverviewKnowledgeSource {
  id: string;
  name: string;
  kind: string;
  plugin: string | null;
  status: string;
  health: KnowledgeHealth;
  progress: number;
  docCount: number;
  lastSyncedAt: string | null;
  /** SharePoint's fixed failure code (`auth_failed`...), else null. */
  syncError: string | null;
}

export interface OverviewAgentRow {
  id: string;
  name: string;
  kind: 'llm' | 'jev';
  provider: string | null;
  model: string | null;
  /** Today in the organisation's time zone. */
  replies: number;
  /** Contract calls by turns and agent steps in flows. */
  calls: number;
  turns: number;
  handoffs: number;
  spendTodayMicroPence: number;
  /** Null for a Jev (rules only, no model budget, D-257). */
  dailyBudgetPence: number | null;
}

export interface OverviewFeedEntry {
  seq: number;
  ts: string;
  type: string;
  summary: string;
  actorKind: string;
  subjectKind: string;
  subjectId: string;
}

export interface OverviewJev {
  /** Decision agents (Jevs) in the workspace. */
  agents: number;
  /** Jev decision steps and Jev turns in the range. */
  decisions: number;
  /** Mean confidence of the answers read, 0 to 1, or null. */
  meanConfidence: number | null;
  /** CONFIDENCE_BINS counts, 50% to 100%. */
  bins: number[];
  /** The rule that decided most turns, or null. */
  topRule: string | null;
}

/** The workspace's health: refreshed on the `ledger` topic, which carries every entry. */
export interface OverviewHealth {
  now: string;
  range: OverviewRange;
  integrations: OverviewIntegration[];
  knowledge: { sources: OverviewKnowledgeSource[]; documents: number };
  ledger: {
    /** Entries in the range. */
    entries: number;
    headSeq: number | null;
    headHash: string | null;
    /** The latest integrity check (`ledger.verified`), if any. */
    verifiedAt: string | null;
    verifiedCount: number | null;
    verifiedFailures: number | null;
  };
  feed: OverviewFeedEntry[];
  handoffs: {
    open: number;
    oldestAt: string | null;
    byChannel: { channel: string; count: number }[];
  };
  guardrails: { blocked: number; masked: number; held: number; previous: number };
  agents: OverviewAgentRow[];
  budget: {
    todayMicroPence: number;
    /** Sum of the model agents' daily budgets. */
    dailyBudgetPence: number;
    /** This calendar month so far, in the organisation's time zone. */
    monthMicroPence: number;
    /** `December`. */
    month: string;
    /** The workspace-wide monthly spend alert threshold, if one is active. */
    monthlyLimitPence: number | null;
  };
  /** Null when no decision agent is set up and Jev decided nothing in the range. */
  jev: OverviewJev | null;
  /** Spend per bucket of the range, micro-pence (the KPI sparkline). */
  spendBuckets: number[];
}

export interface OverviewRangeInput {
  range: OverviewRange;
}

function workspaceOf(reader: RunsReader): WorkspaceId {
  authorize(reader, 'runs:read');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

const attributes = (reader: RunsReader, range: OverviewRange) => ({
  orgId: reader.tenant.orgId,
  workspaceId: reader.workspace.id,
  'weir.overview.range': range,
});

/** A timestamptz expression as ISO UTC with milliseconds. */
const iso = (expr: SQL) =>
  sql`to_char(${expr} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const unitOf = (range: OverviewRange): 'hour' | 'day' => (range === '7d' ? 'day' : 'hour');

interface Series {
  buckets: OverviewBucket[];
  /** Bucket key (`YYYY-MM-DDTHH:MI`, local) to index. */
  index: Map<string, number>;
  /** Start of the first bucket, ISO. */
  start: string;
  nowIndex: number;
}

/** The range's buckets in the organisation's time zone, oldest first. */
async function bucketSeries(
  tx: Tx,
  timeZone: string,
  range: OverviewRange,
  nowIso: string,
): Promise<Series> {
  const local = sql`(${nowIso}::timestamptz at time zone ${timeZone})`;
  const bounds =
    range === 'today'
      ? sql`date_trunc('day', ${local}), date_trunc('day', ${local}) + interval '23 hours', interval '1 hour'`
      : range === '24h'
        ? sql`date_trunc('hour', ${local}) - interval '23 hours', date_trunc('hour', ${local}), interval '1 hour'`
        : sql`date_trunc('day', ${local}) - interval '6 days', date_trunc('day', ${local}), interval '1 day'`;
  const label = range === '7d' ? 'Dy DD' : 'HH24:00';
  const unit = unitOf(range);
  const result = await tx.execute<{ key: string; at: string; label: string; future: boolean }>(sql`
    select to_char(g, 'YYYY-MM-DD"T"HH24:MI') as key,
           ${iso(sql`(g at time zone ${timeZone})`)} as at,
           to_char(g, ${label}) as label,
           g > date_trunc(${unit}, ${local}) as future
      from generate_series(${bounds}) g
     order by g`);
  const buckets = result.rows.map((row) => ({ at: row.at, label: row.label, future: row.future }));
  const index = new Map(result.rows.map((row, i) => [row.key, i]));
  const nowIndex = Math.max(
    0,
    buckets.findLastIndex((b) => !b.future),
  );
  return { buckets, index, start: buckets[0]?.at ?? nowIso, nowIndex };
}

/** The bucket key of a timestamptz column, matching bucketSeries(). */
const keyOf = (column: SQL, unit: 'hour' | 'day', timeZone: string) =>
  sql`to_char(date_trunc(${unit}, ${column} at time zone ${timeZone}), 'YYYY-MM-DD"T"HH24:MI')`;

const num = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
};

export async function getOverviewRuns(
  reader: RunsReader,
  input: OverviewRangeInput,
  deps: OverviewDeps = {},
): Promise<OverviewRuns> {
  const workspaceId = workspaceOf(reader);
  const { range } = input;
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const hourAgo = new Date(now.getTime() - 60 * MINUTE).toISOString();
  const unit = unitOf(range);
  return span('overview.runs', attributes(reader, range), () =>
    withTenant(reader.tenant, async (tx) => {
      const timeZone = await orgTimeZone(tx, reader.tenant.orgId);
      const series = await bucketSeries(tx, timeZone, range, nowIso);
      const window = sql`r.workspace_id = ${workspaceId} and r.test = false
        and r.created_at >= ${series.start}::timestamptz and r.created_at <= ${nowIso}::timestamptz`;
      const duration = sql`extract(epoch from (r.ended_at - r.started_at)) * 1000`;
      const finishedTimed = sql`r.ended_at is not null and r.started_at is not null and r.status <> 'cancelled'`;

      const byBucket = await tx.execute<{
        key: string;
        succeeded: number;
        failed: number;
        in_flight: number;
        cancelled: number;
        p95: number | null;
      }>(sql`
        select ${keyOf(sql`r.created_at`, unit, timeZone)} as key,
               count(*) filter (where r.status in ('completed', 'rejected'))::int as succeeded,
               count(*) filter (where r.status = 'failed')::int as failed,
               count(*) filter (where r.status in ('queued', 'running', 'waiting'))::int as in_flight,
               count(*) filter (where r.status = 'cancelled')::int as cancelled,
               (percentile_cont(0.95) within group (order by ${duration})
                  filter (where ${finishedTimed}))::float8 as p95
          from runs r
         where ${window}
         group by 1`);
      const approvalsByBucket = await tx.execute<{ key: string; n: number }>(sql`
        select ${keyOf(sql`a.created_at`, unit, timeZone)} as key, count(*)::int as n
          from approvals a
         where a.workspace_id = ${workspaceId}
           and a.created_at >= ${series.start}::timestamptz
           and a.created_at <= ${nowIso}::timestamptz
         group by 1`);
      const [totals] = (
        await tx.execute<{
          p50: number | null;
          p95: number | null;
          by_agents: number;
        }>(sql`
          select (percentile_cont(0.5) within group (order by ${duration})
                    filter (where ${finishedTimed}))::float8 as p50,
                 (percentile_cont(0.95) within group (order by ${duration})
                    filter (where ${finishedTimed}))::float8 as p95,
                 count(*) filter (where e.source->>'kind' = 'agent')::int as by_agents
            from runs r
            left join events e on e.id = r.event_id
           where ${window}`)
      ).rows;
      const [retried] = (
        await tx.execute<{ n: number }>(sql`
          select count(*)::int as n
            from steps s
           where s.workspace_id = ${workspaceId}
             and s.created_at >= ${series.start}::timestamptz
             and s.created_at <= ${nowIso}::timestamptz
             and s.attempt > 1`)
      ).rows;

      const buckets: OverviewRunBucket[] = series.buckets.map((b) => ({
        ...b,
        succeeded: 0,
        failed: 0,
        inFlight: 0,
        cancelled: 0,
        successRate: null,
        p95Ms: null,
        approvals: 0,
      }));
      for (const row of byBucket.rows) {
        const bucket = buckets[series.index.get(row.key) ?? -1];
        if (!bucket) continue;
        bucket.succeeded = row.succeeded;
        bucket.failed = row.failed;
        bucket.inFlight = row.in_flight;
        bucket.cancelled = row.cancelled;
        bucket.successRate = successShare(row.succeeded, row.failed);
        bucket.p95Ms = num(row.p95);
      }
      for (const row of approvalsByBucket.rows) {
        const bucket = buckets[series.index.get(row.key) ?? -1];
        if (bucket) bucket.approvals = row.n;
      }
      const sum = (pick: (b: OverviewRunBucket) => number) =>
        buckets.reduce((n, b) => n + pick(b), 0);
      const succeeded = sum((b) => b.succeeded);
      const failed = sum((b) => b.failed);
      const inFlight = sum((b) => b.inFlight);
      const cancelled = sum((b) => b.cancelled);

      // Flow health: runs in the range, runs waiting now and the last hour's outcomes.
      const flowRows = await tx.execute<{
        id: string;
        name: string;
        flow_status: string;
        runs: number;
        succeeded: number;
        failed: number;
        waiting: number;
        finished_hour: number;
        failed_hour: number;
        p95: number | null;
      }>(sql`
        select f.id, f.name, f.status as flow_status,
               count(r.id) filter (where r.created_at >= ${series.start}::timestamptz)::int as runs,
               count(r.id) filter (where r.created_at >= ${series.start}::timestamptz
                                     and r.status in ('completed', 'rejected'))::int as succeeded,
               count(r.id) filter (where r.created_at >= ${series.start}::timestamptz
                                     and r.status = 'failed')::int as failed,
               count(r.id) filter (where r.status = 'waiting')::int as waiting,
               count(r.id) filter (where r.ended_at > ${hourAgo}::timestamptz
                                     and r.status <> 'cancelled')::int as finished_hour,
               count(r.id) filter (where r.ended_at > ${hourAgo}::timestamptz
                                     and r.status = 'failed')::int as failed_hour,
               (percentile_cont(0.95) within group (order by ${duration})
                  filter (where r.created_at >= ${series.start}::timestamptz
                            and ${finishedTimed}))::float8 as p95
          from flows f
          left join runs r
            on r.flow_id = f.id and r.workspace_id = ${workspaceId} and r.test = false
           and (r.created_at >= least(${series.start}::timestamptz, ${hourAgo}::timestamptz)
                or r.status = 'waiting' or r.ended_at > ${hourAgo}::timestamptz)
           and r.created_at <= ${nowIso}::timestamptz
         where f.workspace_id = ${workspaceId} and f.deleted_at is null
         group by f.id, f.name, f.status`);
      const failing = await tx.execute<{
        flow_id: string;
        name: string;
        n: number;
        error: string | null;
      }>(sql`
        select r.flow_id, s.name, count(*)::int as n,
               (array_agg(left(coalesce(s.error, ''), 200) order by s.created_at desc))[1] as error
          from steps s
          join runs r on r.id = s.run_id
         where s.workspace_id = ${workspaceId}
           and s.status = 'failed'
           and r.test = false
           and s.created_at >= ${series.start}::timestamptz
           and s.created_at <= ${nowIso}::timestamptz
         group by r.flow_id, s.name`);
      const topFailing = new Map<string, { name: string; error: string; count: number }>();
      for (const row of failing.rows) {
        const current = topFailing.get(row.flow_id);
        if (!current || row.n > current.count) {
          topFailing.set(row.flow_id, { name: row.name, error: row.error ?? '', count: row.n });
        }
      }
      const flows = sortFlowHealth(
        flowRows.rows
          // Drafts that never ran say nothing about health.
          .filter((row) => row.flow_status !== 'draft' || row.runs > 0 || row.waiting > 0)
          .map((row): OverviewFlowHealth => {
            const counts = {
              runs: row.runs,
              succeeded: row.succeeded,
              failed: row.failed,
              waiting: row.waiting,
              finishedHour: row.finished_hour,
              failedHour: row.failed_hour,
            };
            return {
              id: row.id,
              name: row.name,
              flowStatus: row.flow_status,
              status: flowHealthStatus(counts),
              ...counts,
              successRate: successShare(row.succeeded, row.failed),
              p95Ms: num(row.p95),
              failingStep: topFailing.get(row.id) ?? null,
            };
          }),
      ).slice(0, OVERVIEW_FLOW_ROWS);

      // The 7 x 24 heat strip: runs per local hour over the last seven days, today last.
      const local = sql`(${nowIso}::timestamptz at time zone ${timeZone})`;
      const heatRows = await tx.execute<{ days_ago: number; hour: number; n: number }>(sql`
        select (date_trunc('day', ${local})::date - (r.created_at at time zone ${timeZone})::date)::int as days_ago,
               extract(hour from r.created_at at time zone ${timeZone})::int as hour,
               count(*)::int as n
          from runs r
         where r.workspace_id = ${workspaceId} and r.test = false
           and r.created_at >= ((date_trunc('day', ${local}) - interval '6 days') at time zone ${timeZone})
           and r.created_at <= ${nowIso}::timestamptz
         group by 1, 2`);
      const dayLabels = await tx.execute<{ label: string }>(sql`
        select to_char(date_trunc('day', ${local}) - make_interval(days => i), 'Dy') as label
          from generate_series(6, 0, -1) i`);
      const counts = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
      for (const row of heatRows.rows) {
        const day = counts[6 - row.days_ago];
        if (day && row.hour >= 0 && row.hour < 24) day[row.hour] = row.n;
      }
      const days = dayLabels.rows.map((row) => row.label);
      days[6] = 'Today';

      return {
        now: nowIso,
        range,
        timeZone,
        unit,
        buckets,
        nowIndex: series.nowIndex,
        totals: {
          runs: succeeded + failed + inFlight + cancelled,
          succeeded,
          failed,
          inFlight,
          cancelled,
          successRate: successShare(succeeded, failed),
          p50Ms: num(totals?.p50),
          p95Ms: num(totals?.p95),
          retriedSteps: retried?.n ?? 0,
          startedByAgents: totals?.by_agents ?? 0,
          busiest: busiestIndex(
            buckets.map((b) => b.succeeded + b.failed + b.inFlight + b.cancelled),
          ),
        },
        flows,
        heat: { days, counts },
      };
    }),
  );
}

export async function getOverviewEvents(
  reader: RunsReader,
  input: OverviewRangeInput,
  deps: OverviewDeps = {},
): Promise<OverviewEvents> {
  const workspaceId = workspaceOf(reader);
  const { range } = input;
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  return span('overview.events', attributes(reader, range), () =>
    withTenant(reader.tenant, async (tx) => {
      const timeZone = await orgTimeZone(tx, reader.tenant.orgId);
      const series = await bucketSeries(tx, timeZone, range, nowIso);
      const window = sql`e.workspace_id = ${workspaceId} and e.test = false
        and e.ts >= ${series.start}::timestamptz and e.ts <= ${nowIso}::timestamptz`;
      const sources = await tx.execute<{ kind: string; n: number; blocked: number }>(sql`
        select coalesce(e.source->>'kind', 'api') as kind, count(*)::int as n,
               count(*) filter (where e.status = 'blocked')::int as blocked
          from events e
         where ${window}
         group by 1`);
      const reasons = await tx.execute<{ check: string; n: number }>(sql`
        select coalesce((select c->>'k' from jsonb_array_elements(e.checks) c
                          where c->>'ok' = 'false' limit 1), 'Other') as check,
               count(*)::int as n
          from events e
         where ${window} and e.status = 'blocked'
         group by 1`);
      const received = sources.rows.reduce((n, row) => n + row.n, 0);
      const blocked = sources.rows.reduce((n, row) => n + row.blocked, 0);
      return {
        now: nowIso,
        range,
        received,
        accepted: received - blocked,
        blocked,
        bySource: sources.rows
          .map((row) => ({ kind: row.kind, count: row.n }))
          .sort((a, b) => b.count - a.count || a.kind.localeCompare(b.kind)),
        blockedByReason: reasons.rows
          .map((row) => ({ check: row.check, count: row.n }))
          .sort((a, b) => b.count - a.count || a.check.localeCompare(b.check)),
      };
    }),
  );
}

/** Confidence values in a Jev answers object (`{ name: { confidence } }`); others ignored. */
export function answerConfidences(answers: unknown): number[] {
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) return [];
  const values: number[] = [];
  for (const answer of Object.values(answers as Record<string, unknown>)) {
    if (answer && typeof answer === 'object' && 'confidence' in answer) {
      const c = (answer as { confidence: unknown }).confidence;
      if (typeof c === 'number' && Number.isFinite(c)) values.push(c);
    }
  }
  return values;
}

export async function getOverviewHealth(
  reader: RunsReader,
  input: OverviewRangeInput,
  deps: OverviewDeps = {},
): Promise<OverviewHealth> {
  const workspaceId = workspaceOf(reader);
  const orgId = reader.tenant.orgId;
  const { range } = input;
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const unit = unitOf(range);
  return span('overview.health', attributes(reader, range), () =>
    withTenant(reader.tenant, async (tx) => {
      const timeZone = await orgTimeZone(tx, orgId);
      const series = await bucketSeries(tx, timeZone, range, nowIso);
      const local = sql`(${nowIso}::timestamptz at time zone ${timeZone})`;
      const dayStart = sql`(date_trunc('day', ${local}) at time zone ${timeZone})`;
      const inRange = (column: SQL) =>
        sql`${column} >= ${series.start}::timestamptz and ${column} <= ${nowIso}::timestamptz`;

      // Integrations: MCP connectors, HubSpot, Teams targets and the organisation's model keys.
      const integrationRows = await tx.execute<{
        id: string;
        kind: IntegrationKind;
        name: string;
        status: string;
        updated_at: string;
      }>(sql`
        select id, 'mcp' as kind, name, status, ${iso(sql`updated_at`)} as updated_at
          from mcp_connections where workspace_id = ${workspaceId}
        union all
        select id, 'hubspot', name, status, ${iso(sql`updated_at`)}
          from hubspot_connections where workspace_id = ${workspaceId}
        union all
        select id, 'teams', name, status, ${iso(sql`updated_at`)}
          from notification_targets where workspace_id = ${workspaceId}
        union all
        select id, 'provider', provider, status, ${iso(sql`updated_at`)}
          from provider_credentials where org_id = ${orgId} and status = 'connected'`);
      const integrations = sortIntegrations(
        integrationRows.rows.map((row) => ({
          id: row.id,
          kind: row.kind,
          name: row.name,
          status: row.status,
          health: integrationHealth(row.kind, row.status),
          updatedAt: row.updated_at,
        })),
      );

      const sourceRows = await tx.execute<{
        id: string;
        name: string;
        kind: string;
        plugin: string | null;
        status: string;
        progress: number;
        doc_count: number;
        last_synced_at: string | null;
        sync_status: string | null;
        sync_error: string | null;
      }>(sql`
        select k.id, k.name, k.kind, k.plugin, k.status, k.progress, k.doc_count,
               case when k.last_synced_at is null then null
                    else ${iso(sql`k.last_synced_at`)} end as last_synced_at,
               sp.sync_status, sp.sync_error
          from knowledge_sources k
          left join knowledge_sharepoint sp on sp.source_id = k.id
         where k.workspace_id = ${workspaceId} and k.deleted_at is null
         order by k.name, k.id`);
      const healthRank: Record<KnowledgeHealth, number> = { error: 0, syncing: 1, ok: 2 };
      const sources = sourceRows.rows
        .map(
          (row): OverviewKnowledgeSource => ({
            id: row.id,
            name: row.name,
            kind: row.kind,
            plugin: row.plugin,
            status: row.status,
            health: knowledgeHealth(row.status, row.sync_status),
            progress: row.progress,
            docCount: row.doc_count,
            lastSyncedAt: row.last_synced_at,
            syncError: row.sync_error,
          }),
        )
        .sort((a, b) => healthRank[a.health] - healthRank[b.health]);

      const [ledgerRow] = (
        await tx.execute<{
          entries: number;
          head_seq: string | null;
          head_hash: string | null;
        }>(sql`
          select (select count(*)::int from ledger_entries
                   where workspace_id = ${workspaceId} and ${inRange(sql`ts`)}) as entries,
                 h.seq as head_seq, h.hash as head_hash
            from (select 1) one
            left join lateral (select seq, hash from ledger_entries
                                where workspace_id = ${workspaceId}
                                order by seq desc limit 1) h on true`)
      ).rows;
      const [verified] = (
        await tx.execute<{ ts: string; count: unknown; failures: unknown }>(sql`
          select ${iso(sql`ts`)} as ts, payload->'count' as count, payload->'failures' as failures
            from ledger_entries
           where workspace_id = ${workspaceId} and type = 'ledger.verified'
           order by seq desc limit 1`)
      ).rows;
      const feedRows = await tx.execute<{
        seq: string;
        ts: string;
        type: string;
        summary: string;
        actor_kind: string | null;
        subject_kind: string | null;
        subject_id: string | null;
      }>(sql`
        select seq, ${iso(sql`ts`)} as ts, type, summary, actor->>'kind' as actor_kind,
               subject->>'kind' as subject_kind, subject->>'id' as subject_id
          from ledger_entries
         where workspace_id = ${workspaceId}
         order by seq desc limit ${OVERVIEW_FEED_ROWS}`);

      const [handoffRow] = (
        await tx.execute<{ open: number; oldest: string | null }>(sql`
          select count(*)::int as open,
                 case when count(*) = 0 then null else ${iso(sql`min(created_at)`)} end as oldest
            from conversation_handoffs
           where workspace_id = ${workspaceId} and status = 'open'`)
      ).rows;
      const channelRows = await tx.execute<{ channel: string; n: number }>(sql`
        select coalesce(channel, 'run') as channel, count(*)::int as n
          from conversation_handoffs
         where workspace_id = ${workspaceId} and status = 'open'
         group by 1 order by 2 desc, 1`);

      // Guardrail interventions in the range and the same length before it.
      const rangeMs = now.getTime() - Date.parse(series.start);
      const previousStart = new Date(Date.parse(series.start) - rangeMs).toISOString();
      const [guard] = (
        await tx.execute<{ blocked: number; masked: number; held: number; previous: number }>(sql`
          select
            (select count(*)::int from events
              where workspace_id = ${workspaceId} and status = 'blocked' and ${inRange(sql`ts`)}) as blocked,
            (select count(*)::int from agent_turns
              where workspace_id = ${workspaceId} and pii_masked > 0 and ${inRange(sql`created_at`)}) as masked,
            (select count(*)::int from approvals
              where workspace_id = ${workspaceId} and ${inRange(sql`created_at`)}) as held,
            (select count(*)::int from events
              where workspace_id = ${workspaceId} and status = 'blocked'
                and ts >= ${previousStart}::timestamptz and ts < ${series.start}::timestamptz)
            + (select count(*)::int from agent_turns
              where workspace_id = ${workspaceId} and pii_masked > 0
                and created_at >= ${previousStart}::timestamptz and created_at < ${series.start}::timestamptz)
            + (select count(*)::int from approvals
              where workspace_id = ${workspaceId}
                and created_at >= ${previousStart}::timestamptz and created_at < ${series.start}::timestamptz)
              as previous`)
      ).rows;

      // The agent leaderboard: today in the organisation's time zone (budgets are daily).
      const agentRows = await tx.execute<{
        id: string;
        name: string;
        kind: 'llm' | 'jev';
        provider: string | null;
        model: string | null;
        daily_budget_pence: number | null;
      }>(sql`
        select id, name, kind, provider, model, daily_budget_pence
          from agents
         where workspace_id = ${workspaceId} and deleted_at is null
         order by name, id`);
      const turnRows = await tx.execute<{
        agent_id: string;
        replies: number;
        calls: number;
        turns: number;
      }>(sql`
        select agent_id,
               count(*) filter (where action = 'answered')::int as replies,
               count(*) filter (where action = 'called_contract')::int as calls,
               count(*) filter (where action is distinct from 'skipped')::int as turns
          from agent_turns
         where workspace_id = ${workspaceId} and created_at >= ${dayStart}
           and created_at <= ${nowIso}::timestamptz
         group by 1`);
      const handoffsByAgent = await tx.execute<{ agent_id: string; n: number }>(sql`
        select agent_id, count(*)::int as n
          from conversation_handoffs
         where workspace_id = ${workspaceId} and agent_id is not null
           and created_at >= ${dayStart} and created_at <= ${nowIso}::timestamptz
         group by 1`);
      const ids = agentRows.rows.map((row) => row.id as AgentId);
      const spend = await agentSpendToday(tx, { orgId, workspaceId, agentIds: ids, now });
      const turns = new Map(turnRows.rows.map((row) => [row.agent_id, row]));
      const handoffs = new Map(handoffsByAgent.rows.map((row) => [row.agent_id, row.n]));
      const agents = agentRows.rows.map((row): OverviewAgentRow => {
        const t = turns.get(row.id);
        const s = spend.get(row.id as AgentId);
        return {
          id: row.id,
          name: row.name,
          kind: row.kind,
          provider: row.provider,
          model: row.model,
          replies: t?.replies ?? 0,
          calls: (t?.calls ?? 0) + (s?.steps ?? 0),
          turns: (t?.turns ?? 0) + (s?.steps ?? 0),
          handoffs: handoffs.get(row.id) ?? 0,
          spendTodayMicroPence: s?.spentMicroPence ?? 0,
          dailyBudgetPence: row.kind === 'llm' ? (num(row.daily_budget_pence) ?? 0) : null,
        };
      });

      // Budget: today live, earlier days of this month from the daily roll-up (D-283).
      const [month] = (
        await tx.execute<{ earlier: string | null; month: string; limit_pence: string | null }>(sql`
          select (select coalesce(sum(cost_micro_pence), 0)::text from spend_daily
                   where workspace_id = ${workspaceId}
                     and day >= date_trunc('month', ${local})::date
                     and day < date_trunc('day', ${local})::date) as earlier,
                 to_char(${local}, 'FMMonth') as month,
                 (select min(threshold_pence)::text from spend_alert_rules
                   where workspace_id = ${workspaceId} and kind = 'monthly'
                     and agent_id is null and status = 'active') as limit_pence`)
      ).rows;
      const todayMicroPence = agents.reduce((n, a) => n + a.spendTodayMicroPence, 0);

      // Spend per bucket of the range (turns and agent steps), for the KPI sparkline.
      const spendRows = await tx.execute<{ key: string; cost: string }>(sql`
        select key, sum(cost)::text as cost from (
          select ${keyOf(sql`created_at`, unit, timeZone)} as key, cost_micro_pence as cost
            from agent_turns
           where workspace_id = ${workspaceId} and ${inRange(sql`created_at`)}
          union all
          select ${keyOf(sql`created_at`, unit, timeZone)},
                 coalesce((agent->>'costMicroPence')::bigint, 0)
            from steps
           where workspace_id = ${workspaceId} and type = 'agent' and ${inRange(sql`created_at`)}
        ) spend group by key`);
      const spendBuckets = new Array<number>(series.buckets.length).fill(0);
      for (const row of spendRows.rows) {
        const i = series.index.get(row.key);
        if (i !== undefined) spendBuckets[i] = num(row.cost) ?? 0;
      }

      // Jev (D-309): decision steps and decision-agent turns in the range. Only when set up.
      const jevAgents = agents.filter((a) => a.kind === 'jev').length;
      const jevSteps = await tx.execute<{ answers: unknown }>(sql`
        select output->'answers' as answers
          from steps
         where workspace_id = ${workspaceId} and type = 'jev' and status = 'completed'
           and ${inRange(sql`created_at`)}
         order by created_at desc limit ${JEV_SAMPLE}`);
      const jevTurns =
        jevAgents > 0
          ? await tx.execute<{ match: unknown }>(sql`
              select jev_match as match
                from agent_turns
               where workspace_id = ${workspaceId} and jev_match is not null
                 and ${inRange(sql`created_at`)}
               order by created_at desc limit ${JEV_SAMPLE}`)
          : { rows: [] as { match: unknown }[] };
      let jev: OverviewJev | null = null;
      if (jevAgents > 0 || jevSteps.rows.length > 0) {
        const confidences: number[] = [];
        for (const row of jevSteps.rows) confidences.push(...answerConfidences(row.answers));
        const rules = new Map<string, number>();
        for (const row of jevTurns.rows) {
          const match = row.match as { name?: unknown; otherwise?: unknown; jev?: unknown } | null;
          if (!match || typeof match !== 'object') continue;
          if (typeof match.name === 'string' && match.otherwise !== true) {
            rules.set(match.name, (rules.get(match.name) ?? 0) + 1);
          }
          const asked = match.jev as { answers?: unknown } | undefined;
          if (asked && typeof asked === 'object') {
            confidences.push(...answerConfidences(asked.answers));
          }
        }
        let topRule: string | null = null;
        let topCount = 0;
        for (const [name, n] of rules) {
          if (n > topCount || (n === topCount && topRule !== null && name < topRule)) {
            topRule = name;
            topCount = n;
          }
        }
        jev = {
          agents: jevAgents,
          decisions: jevSteps.rows.length + jevTurns.rows.length,
          meanConfidence: mean(confidences),
          bins:
            confidences.length > 0
              ? confidenceHistogram(confidences)
              : new Array(CONFIDENCE_BINS).fill(0),
          topRule,
        };
      }

      const documents = sources.reduce((n, s) => n + s.docCount, 0);
      return {
        now: nowIso,
        range,
        integrations,
        knowledge: { sources, documents },
        ledger: {
          entries: ledgerRow?.entries ?? 0,
          headSeq: num(ledgerRow?.head_seq),
          headHash: ledgerRow?.head_hash ?? null,
          verifiedAt: verified?.ts ?? null,
          verifiedCount: num(verified?.count),
          verifiedFailures: num(verified?.failures),
        },
        feed: feedRows.rows.map((row) => ({
          seq: Number(row.seq),
          ts: row.ts,
          type: row.type,
          summary: row.summary,
          actorKind: row.actor_kind ?? '',
          subjectKind: row.subject_kind ?? '',
          subjectId: row.subject_id ?? '',
        })),
        handoffs: {
          open: handoffRow?.open ?? 0,
          oldestAt: handoffRow?.oldest ?? null,
          byChannel: channelRows.rows.map((row) => ({ channel: row.channel, count: row.n })),
        },
        guardrails: {
          blocked: guard?.blocked ?? 0,
          masked: guard?.masked ?? 0,
          held: guard?.held ?? 0,
          previous: guard?.previous ?? 0,
        },
        agents,
        budget: {
          todayMicroPence,
          dailyBudgetPence: agents.reduce((n, a) => n + (a.dailyBudgetPence ?? 0), 0),
          monthMicroPence: (num(month?.earlier) ?? 0) + todayMicroPence,
          month: month?.month ?? '',
          monthlyLimitPence: num(month?.limit_pence),
        },
        jev,
        spendBuckets,
      };
    }),
  );
}
