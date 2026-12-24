// Reading the Overview dashboard (T6.4, SPEC FR-05, prototype main-pages.md §1, D-69, D-146): the
// gateway traffic of the last hour (KPI, throughput buckets, guardrail interventions), the work in
// flight (active runs, the one-hour success rate, recent runs, agent activity and spend today), the
// pending approvals summary and, for an empty workspace, the onboarding checklist. Each part is one
// short withTenant() transaction (RLS, SEC-01) of aggregate queries over bounded index ranges
// (events_workspace_ts_idx, events_blocked_ts_idx, runs_active_idx, runs_workspace_ended_idx,
// agent_turns_agent_created_idx, steps_workspace_idx). Reads need `runs:read` (every role).

import { authorize } from '@weir/auth/authz';
import { type AgentId, agentSpendToday, schema, type WorkspaceId, withTenant } from '@weir/db';
import { DEFAULT_RUN_FILTERS, NotFound } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, count, eq, isNull, ne, sql } from 'drizzle-orm';
import { listRuns, type RunListItem, type RunsReader } from '../runs/query';

const {
  agents,
  agentTurns,
  approvals,
  contracts,
  events,
  flows,
  invitations,
  members,
  providerCredentials,
  runs,
  steps,
} = schema;

/** One-minute buckets in the throughput chart (prototype: the last 60 minutes). */
export const OVERVIEW_BUCKETS = 60;
/** Guardrail interventions listed (prototype: the last 4). */
export const OVERVIEW_INTERVENTIONS = 4;
/** Recent runs listed (prototype: the last 8). */
export const OVERVIEW_RECENT_RUNS = 8;

const MINUTE = 60_000;

export interface OverviewDeps {
  /** The injected clock (tests); the request time otherwise. */
  now?: () => Date;
}

export interface ThroughputBucket {
  /** Start of the minute, ISO. */
  at: string;
  accepted: number;
  blocked: number;
}

export interface GuardrailIntervention {
  id: string;
  name: string;
  reason: string;
  ts: string;
}

/** Gateway traffic: refreshed on the `events` topic. */
export interface OverviewTraffic {
  now: string;
  /** Events with `ts` in the last 15 minutes. */
  last15: number;
  /** Events in the 15 minutes before that. */
  previous15: number;
  /** OVERVIEW_BUCKETS one-minute buckets, oldest first; the last one ends now. */
  buckets: ThroughputBucket[];
  /** Latest blocked events, newest first. */
  interventions: GuardrailIntervention[];
}

export interface OverviewAgentActivity {
  id: string;
  name: string;
  /** Conversation turns in the last hour (skipped turns excluded). */
  turns: number;
  /** Agent steps in flow runs in the last hour. */
  steps: number;
  /** Spend today in the organisation's time zone (D-120), integer micro-pence. */
  spendTodayMicroPence: number;
  dailyBudgetPence: number;
}

/** Work in flight: refreshed on the `runs` topic. */
export interface OverviewWork {
  now: string;
  /** Runs running or waiting. */
  activeRuns: number;
  /** Of those, runs waiting on a person or an event. */
  waitingRuns: number;
  /** D-69: non-test runs that ended in the last hour, excluding cancelled. */
  finished: number;
  /** Of those, completed or rejected. */
  succeeded: number;
  recentRuns: RunListItem[];
  /** D-312: who started each recent run (its triggering event's source), by run ID. */
  recentSources: Record<string, { kind: string; label: string }>;
  /** Workspace agents by name. */
  agents: OverviewAgentActivity[];
}

/** Pending approvals: refreshed on the `approvals` topic. */
export interface OverviewApprovals {
  pending: number;
  oldestAt: string | null;
}

export type OnboardingStepKey = 'provider' | 'agent' | 'contract' | 'flow' | 'event' | 'team';

export interface OverviewOnboarding {
  /** FR-05: the workspace has no flows and no agents, so the checklist replaces the dashboard. */
  empty: boolean;
  done: Record<OnboardingStepKey, boolean>;
}

function workspaceOf(reader: RunsReader): WorkspaceId {
  authorize(reader, 'runs:read');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

const attributes = (reader: RunsReader) => ({
  orgId: reader.tenant.orgId,
  workspaceId: reader.workspace.id,
});

/** Start of the current minute's bucket window: the buckets end at the end of the current minute. */
function windowStart(now: Date): Date {
  const minute = Math.floor(now.getTime() / MINUTE) * MINUTE;
  return new Date(minute - (OVERVIEW_BUCKETS - 1) * MINUTE);
}

export async function getOverviewTraffic(
  reader: RunsReader,
  deps: OverviewDeps = {},
): Promise<OverviewTraffic> {
  const workspaceId = workspaceOf(reader);
  const now = deps.now?.() ?? new Date();
  const start = windowStart(now);
  // The KPI windows are exact (now - 15 min, now - 30 min), so they may start before the first
  // bucket's minute; the scan covers both.
  const scanFrom = new Date(Math.min(start.getTime(), now.getTime() - 30 * MINUTE));
  const nowIso = now.toISOString();
  const last15From = new Date(now.getTime() - 15 * MINUTE).toISOString();
  const previous15From = new Date(now.getTime() - 30 * MINUTE).toISOString();
  return span('overview.traffic', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const grouped = await tx.execute<{
        minute: string;
        accepted: number;
        blocked: number;
        last15: number;
        previous15: number;
      }>(sql`
        select to_char(date_trunc('minute', ${events.ts}) at time zone 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:00.000"Z"') as minute,
               count(*) filter (where ${events.status} = 'accepted')::int as accepted,
               count(*) filter (where ${events.status} = 'blocked')::int as blocked,
               count(*) filter (where ${events.ts} > ${last15From}::timestamptz)::int as last15,
               count(*) filter (where ${events.ts} > ${previous15From}::timestamptz
                                  and ${events.ts} <= ${last15From}::timestamptz)::int as previous15
          from ${events}
         where ${events.workspaceId} = ${workspaceId}
           and ${events.ts} >= ${scanFrom.toISOString()}::timestamptz
           and ${events.ts} <= ${nowIso}::timestamptz
         group by 1`);
      const byMinute = new Map(grouped.rows.map((row) => [row.minute, row]));
      const buckets: ThroughputBucket[] = [];
      for (let i = 0; i < OVERVIEW_BUCKETS; i += 1) {
        const at = new Date(start.getTime() + i * MINUTE).toISOString();
        const row = byMinute.get(at);
        buckets.push({ at, accepted: row?.accepted ?? 0, blocked: row?.blocked ?? 0 });
      }
      let last15 = 0;
      let previous15 = 0;
      for (const row of grouped.rows) {
        last15 += row.last15;
        previous15 += row.previous15;
      }
      const blocked = await tx
        .select({ id: events.id, name: events.name, reason: events.reason, ts: events.ts })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), eq(events.status, 'blocked')))
        .orderBy(sql`${events.ts} desc`)
        .limit(OVERVIEW_INTERVENTIONS);
      return {
        now: nowIso,
        last15,
        previous15,
        buckets,
        interventions: blocked.map((row) => ({ ...row, reason: row.reason ?? '' })),
      };
    }),
  );
}

export async function getOverviewWork(
  reader: RunsReader,
  deps: OverviewDeps = {},
): Promise<OverviewWork> {
  const workspaceId = workspaceOf(reader);
  const now = deps.now?.() ?? new Date();
  const nowIso = now.toISOString();
  const hourAgo = new Date(now.getTime() - 60 * MINUTE).toISOString();
  const recent = await listRuns(reader, {
    filters: { ...DEFAULT_RUN_FILTERS, test: true },
    limit: OVERVIEW_RECENT_RUNS,
  });
  return span('overview.work', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const [active] = await tx
        .select({
          active: sql<number>`count(*)::int`,
          waiting: sql<number>`(count(*) filter (where ${runs.status} = 'waiting'))::int`,
        })
        .from(runs)
        .where(
          and(eq(runs.workspaceId, workspaceId), sql`${runs.status} in ('running', 'waiting')`),
        );
      const [finished] = await tx
        .select({
          finished: sql<number>`count(*)::int`,
          succeeded: sql<number>`(count(*) filter (where ${runs.status} in ('completed', 'rejected')))::int`,
        })
        .from(runs)
        .where(
          and(
            eq(runs.workspaceId, workspaceId),
            sql`${runs.endedAt} is not null`,
            sql`${runs.endedAt} > ${hourAgo}::timestamptz`,
            sql`${runs.endedAt} <= ${nowIso}::timestamptz`,
            eq(runs.test, false),
            ne(runs.status, 'cancelled'),
          ),
        );
      const list = await tx
        .select({
          id: agents.id,
          name: agents.name,
          dailyBudgetPence: sql<number>`${agents.dailyBudgetPence}`,
        })
        .from(agents)
        // D-257: the card shows spend against budgets, which only model-driven agents have.
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
            eq(agents.kind, 'llm'),
          ),
        )
        .orderBy(asc(agents.name));
      const ids = list.map((a) => a.id as AgentId);
      const turns = new Map<string, number>();
      const agentSteps = new Map<string, number>();
      if (ids.length > 0) {
        const turnRows = await tx.execute<{ agent_id: string; n: number }>(sql`
          select ${agentTurns.agentId} as agent_id, count(*)::int as n
            from ${agentTurns}
           where ${agentTurns.workspaceId} = ${workspaceId}
             and ${agentTurns.agentId} = any(${sql.param(ids)}::text[])
             and ${agentTurns.createdAt} > ${hourAgo}::timestamptz
             and ${agentTurns.action} is distinct from 'skipped'
           group by 1`);
        for (const row of turnRows.rows) turns.set(row.agent_id, row.n);
        const stepRows = await tx.execute<{ agent_id: string; n: number }>(sql`
          select ${steps.agent}->>'agentId' as agent_id, count(*)::int as n
            from ${steps}
           where ${steps.workspaceId} = ${workspaceId}
             and ${steps.createdAt} > ${hourAgo}::timestamptz
             and ${steps.type} = 'agent'
           group by 1`);
        for (const row of stepRows.rows) agentSteps.set(row.agent_id, row.n);
      }
      const spend = await agentSpendToday(tx, {
        orgId: reader.tenant.orgId,
        workspaceId,
        agentIds: ids,
        now,
      });
      const recentSources: Record<string, { kind: string; label: string }> = {};
      const recentIds = recent.items.map((r) => r.id);
      if (recentIds.length > 0) {
        const sourceRows = await tx.execute<{ id: string; kind: string; label: string }>(sql`
          select ${runs.id} as id, ${events.source}->>'kind' as kind,
                 ${events.source}->>'label' as label
            from ${runs}
            join ${events} on ${events.id} = ${runs.eventId}
           where ${runs.workspaceId} = ${workspaceId}
             and ${runs.id} = any(${sql.param(recentIds)}::text[])`);
        for (const row of sourceRows.rows) {
          recentSources[row.id] = { kind: row.kind ?? '', label: row.label ?? '' };
        }
      }
      return {
        now: nowIso,
        activeRuns: active?.active ?? 0,
        waitingRuns: active?.waiting ?? 0,
        finished: finished?.finished ?? 0,
        succeeded: finished?.succeeded ?? 0,
        recentRuns: recent.items,
        recentSources,
        agents: list.map((agent) => ({
          id: agent.id,
          name: agent.name,
          turns: turns.get(agent.id) ?? 0,
          steps: agentSteps.get(agent.id) ?? 0,
          spendTodayMicroPence: spend.get(agent.id as AgentId)?.spentMicroPence ?? 0,
          dailyBudgetPence: agent.dailyBudgetPence,
        })),
      };
    }),
  );
}

export async function getOverviewApprovals(reader: RunsReader): Promise<OverviewApprovals> {
  const workspaceId = workspaceOf(reader);
  return span('overview.approvals', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const [row] = await tx
        .select({
          pending: sql<number>`count(*)::int`,
          oldestAt: sql<string | null>`to_char(min(${approvals.createdAt}) at time zone 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
        })
        .from(approvals)
        .where(and(eq(approvals.workspaceId, workspaceId), eq(approvals.status, 'pending')));
      return { pending: row?.pending ?? 0, oldestAt: row?.oldestAt ?? null };
    }),
  );
}

/** FR-05: each checklist item is computed from real data (prototype main-pages.md §1.7, D-146). */
export async function getOverviewOnboarding(reader: RunsReader): Promise<OverviewOnboarding> {
  const workspaceId = workspaceOf(reader);
  const orgId = reader.tenant.orgId;
  return span('overview.onboarding', attributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      // One client per transaction: the checks run one after another, each stops at one row.
      const exists = async (query: PromiseLike<unknown[]>) => (await query).length > 0;
      const provider = await exists(
        tx
          .select({ id: providerCredentials.id })
          .from(providerCredentials)
          .where(
            and(eq(providerCredentials.orgId, orgId), eq(providerCredentials.status, 'connected')),
          )
          .limit(1),
      );
      const agent = await exists(
        tx
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)))
          .limit(1),
      );
      const contract = await exists(
        tx
          .select({ id: contracts.id })
          .from(contracts)
          .where(eq(contracts.workspaceId, workspaceId))
          .limit(1),
      );
      const flowStatuses = await tx
        .selectDistinct({ status: flows.status })
        .from(flows)
        .where(and(eq(flows.workspaceId, workspaceId), isNull(flows.deletedAt)));
      const event = await exists(
        tx
          .select({ id: events.id })
          .from(events)
          .where(eq(events.workspaceId, workspaceId))
          .limit(1),
      );
      const invited = await exists(
        tx
          .select({ id: invitations.id })
          .from(invitations)
          .where(and(eq(invitations.orgId, orgId), eq(invitations.status, 'pending')))
          .limit(1),
      );
      const [team] = await tx
        .select({ n: count() })
        .from(members)
        .where(and(eq(members.orgId, orgId), ne(members.status, 'suspended')));
      return {
        empty: flowStatuses.length === 0 && !agent,
        done: {
          provider,
          agent,
          contract,
          flow: flowStatuses.some((row) => row.status === 'active'),
          event,
          team: invited || (team?.n ?? 0) > 1,
        },
      };
    }),
  );
}
