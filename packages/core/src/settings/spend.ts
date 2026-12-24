// Spend (SPEC FR-47, FR-102, FR-120, D-159, D-283): model spend per workspace, agent, provider and
// model by calendar day in the organisation's time zone. Spend is the cost of agent conversation
// turns plus flow agent steps (test runs and the Playground included), "How this sounds" samples
// (D-232) and agent tests (D-288), as the daily budget counts it (agentSpendToday, D-120). A step a manual retry memoised keeps the cost of its one model
// call (FR-75 marks the original row; nothing is copied).
//
// The nightly `usage.rollup_org` job rewrites `spend_daily` for the last SPEND_ROLLUP_DAYS days
// (and back to SPEND_BACKFILL_DAYS the first time). Readers take days older than the live window
// from that table, because retention later scrubs the cost recorded on old steps (D-151), and the
// most recent days straight from turns and steps, so today is always current. Every database
// access goes through withTenant() (golden rule 1).

import {
  type AgentId,
  agents,
  isId,
  type OrgId,
  organisations,
  spendDaily,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import {
  addDays,
  dayInTimeZone,
  SPEND_BACKFILL_DAYS,
  SPEND_LIVE_DAYS,
  type SpendSource,
  spendDashboardQuerySchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { check, orgTenant, type SettingsActor, type SettingsDeps } from './settings';
import {
  type SpendDashboard,
  type SpendNames,
  type SpendRow,
  summariseSpend,
} from './spend-summary';

/**
 * Days the nightly roll-up recomputes. No more than the shortest payload retention (7 days,
 * D-151), so the steps it reads still carry their cost; more than SPEND_LIVE_DAYS, so a few missed
 * nights leave no gap.
 */
const SPEND_ROLLUP_DAYS = 7;
const INSERT_BATCH = 500;

const systemClock = { now: () => new Date() };

const num = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/** A non-negative whole number from a step's `agent` field, or 0 (scrubbed or missing). */
const jsonCount = (key: string) =>
  sql.raw(
    `case when jsonb_typeof(s.agent->'${key}') = 'number' then greatest(floor((s.agent->>'${key}')::numeric), 0) else 0 end`,
  );
const jsonText = (key: string, max: number) =>
  sql.raw(
    `left(case when jsonb_typeof(s.agent->'${key}') = 'string' then s.agent->>'${key}' else '' end, ${max})`,
  );

/**
 * Spend from agent turns and flow agent steps on local days `from` to `to` (inclusive) in
 * `workspaceIds`, grouped as `spend_daily` stores it. Rows of agents that do not exist in the
 * workspace (a scrubbed step) are left out.
 */
async function liveSpendRows(
  tx: Tx,
  query: { workspaceIds: readonly string[]; timeZone: string; from: string; to: string },
): Promise<SpendRow[]> {
  if (query.workspaceIds.length === 0 || query.from > query.to) return [];
  const ws = sql`string_to_array(${query.workspaceIds.join(',')}, ',')`;
  const tz = query.timeZone;
  const result = await tx.execute<{
    workspace_id: string;
    day: string;
    agent_id: string;
    source: string;
    provider: string;
    model: string;
    calls: string;
    tokens_in: string;
    tokens_out: string;
    cost: string;
  }>(sql`
    with bounds as (
      select (${query.from}::date)::timestamp at time zone ${tz} as start_at,
             (${query.to}::date + 1)::timestamp at time zone ${tz} as end_at
    ), usage as (
      select t.workspace_id,
             to_char(t.created_at at time zone ${tz}, 'YYYY-MM-DD') as day,
             t.agent_id,
             'turn' as source,
             left(coalesce(t.provider, ''), 50) as provider,
             left(coalesce(t.model, ''), 200) as model,
             (t.action is distinct from 'skipped')::int as calls,
             t.tokens_in::numeric as tokens_in,
             t.tokens_out::numeric as tokens_out,
             t.cost_micro_pence::numeric as cost
        from agent_turns t, bounds b
       where t.workspace_id = any(${ws})
         and t.created_at >= b.start_at and t.created_at < b.end_at
      union all
      select s.workspace_id,
             to_char(s.created_at at time zone ${tz}, 'YYYY-MM-DD') as day,
             s.agent->>'agentId' as agent_id,
             'step' as source,
             ${jsonText('provider', 50)} as provider,
             ${jsonText('model', 200)} as model,
             1 as calls,
             ${jsonCount('tokensIn')} as tokens_in,
             ${jsonCount('tokensOut')} as tokens_out,
             ${jsonCount('costMicroPence')} as cost
        from steps s, bounds b
       where s.workspace_id = any(${ws})
         and s.type = 'agent' and jsonb_typeof(s.agent) = 'object'
         and s.created_at >= b.start_at and s.created_at < b.end_at
      union all
      select p.workspace_id,
             to_char(p.created_at at time zone ${tz}, 'YYYY-MM-DD') as day,
             p.agent_id,
             'preview' as source,
             left(p.provider, 50) as provider,
             left(p.model, 200) as model,
             1 as calls,
             p.tokens_in::numeric as tokens_in,
             p.tokens_out::numeric as tokens_out,
             p.cost_micro_pence::numeric as cost
        from agent_previews p, bounds b
       where p.workspace_id = any(${ws})
         and p.created_at >= b.start_at and p.created_at < b.end_at
      union all
      -- D-288: a test result spends when it finishes, as agentSpendToday counts it.
      select r.workspace_id,
             to_char(r.ended_at at time zone ${tz}, 'YYYY-MM-DD') as day,
             r.agent_id,
             'test' as source,
             left(coalesce(r.provider, ''), 50) as provider,
             left(coalesce(r.model, ''), 200) as model,
             (r.provider is not null)::int as calls,
             r.tokens_in::numeric as tokens_in,
             r.tokens_out::numeric as tokens_out,
             r.cost_micro_pence::numeric as cost
        from agent_test_results r, bounds b
       where r.workspace_id = any(${ws})
         and r.ended_at >= b.start_at and r.ended_at < b.end_at
    )
    select u.workspace_id, u.day, u.agent_id, u.source, u.provider, u.model,
           sum(u.calls)::text as calls, sum(u.tokens_in)::text as tokens_in,
           sum(u.tokens_out)::text as tokens_out, sum(u.cost)::text as cost
      from usage u
      join agents a on a.id = u.agent_id and a.workspace_id = u.workspace_id
     group by u.workspace_id, u.day, u.agent_id, u.source, u.provider, u.model
    having sum(u.calls) > 0 or sum(u.cost) > 0 or sum(u.tokens_in + u.tokens_out) > 0`);
  return result.rows.map((row) => ({
    workspaceId: row.workspace_id,
    day: row.day,
    agentId: row.agent_id,
    source: row.source as SpendSource,
    provider: row.provider,
    model: row.model,
    calls: num(row.calls),
    tokensIn: num(row.tokens_in),
    tokensOut: num(row.tokens_out),
    costMicroPence: num(row.cost),
  }));
}

/**
 * Spend on local days `from` to `today` in `workspaceIds`: the roll-up for days before the live
 * window, turns and steps from then on. Until the first roll-up has run for the organisation,
 * every day comes from turns and steps.
 */
export async function loadSpendRows(
  tx: Tx,
  query: {
    orgId: OrgId;
    workspaceIds: readonly string[];
    timeZone: string;
    from: string;
    today: string;
  },
): Promise<SpendRow[]> {
  if (query.workspaceIds.length === 0) return [];
  const [rolled] = await tx
    .select({ day: spendDaily.day })
    .from(spendDaily)
    .where(eq(spendDaily.orgId, query.orgId))
    .limit(1);
  const liveFrom = rolled ? addDays(query.today, -(SPEND_LIVE_DAYS - 1)) : query.from;
  const stored =
    query.from < liveFrom
      ? await tx
          .select({
            workspaceId: spendDaily.workspaceId,
            day: spendDaily.day,
            agentId: spendDaily.agentId,
            source: spendDaily.source,
            provider: spendDaily.provider,
            model: spendDaily.model,
            calls: spendDaily.calls,
            tokensIn: spendDaily.tokensIn,
            tokensOut: spendDaily.tokensOut,
            costMicroPence: spendDaily.costMicroPence,
          })
          .from(spendDaily)
          .where(
            and(
              eq(spendDaily.orgId, query.orgId),
              inArray(spendDaily.workspaceId, [...query.workspaceIds] as WorkspaceId[]),
              gte(spendDaily.day, query.from),
              lt(spendDaily.day, liveFrom),
            ),
          )
      : [];
  const live = await liveSpendRows(tx, {
    workspaceIds: query.workspaceIds,
    timeZone: query.timeZone,
    from: laterDay(query.from, liveFrom),
    to: query.today,
  });
  return [...stored, ...live];
}

/** The later of two `YYYY-MM-DD` days. */
const laterDay = (a: string, b: string): string => (a.localeCompare(b) >= 0 ? a : b);

/** The organisation's time zone (UTC when unknown). */
export async function orgTimeZone(tx: Tx, orgId: OrgId): Promise<string> {
  const [org] = await tx
    .select({ timeZone: organisations.timeZone })
    .from(organisations)
    .where(eq(organisations.id, orgId));
  return org?.timeZone ?? 'UTC';
}

/**
 * Settings > Billing and usage, Spend (D-283). Every member may read it, as the usage meters.
 * `input` is `{ days, workspaceId }` (`spendDashboardQuerySchema`); a workspace outside the
 * organisation shows every workspace.
 */
export async function getSpendDashboard(
  actor: SettingsActor,
  input: unknown,
  deps: SettingsDeps = {},
): Promise<SpendDashboard> {
  check(actor);
  const parsed = parseInput(spendDashboardQuerySchema, input, 'Check the spend filters.');
  const now = (deps.clock ?? systemClock).now();
  const { tenant } = await orgTenant(actor);
  const workspaceId =
    parsed.workspaceId && tenant.workspaceIds.includes(parsed.workspaceId as WorkspaceId)
      ? parsed.workspaceId
      : null;
  return span('settings.spend_dashboard', { orgId: tenant.orgId, days: parsed.days }, () =>
    withTenant(tenant, async (tx) => {
      const timeZone = await orgTimeZone(tx, tenant.orgId);
      const today = dayInTimeZone(now, timeZone);
      const from = addDays(today, -(parsed.days - 1));
      const rows = await loadSpendRows(tx, {
        orgId: tenant.orgId,
        workspaceIds: workspaceId ? [workspaceId] : tenant.workspaceIds,
        timeZone,
        from,
        today,
      });
      const wsRows = await tx
        .select({ id: workspaces.id, name: workspaces.name, archivedAt: workspaces.archivedAt })
        .from(workspaces)
        .where(eq(workspaces.orgId, tenant.orgId));
      const agentIds = [...new Set(rows.map((row) => row.agentId))];
      const agentRows =
        agentIds.length > 0
          ? await tx
              .select({ id: agents.id, name: agents.name, deletedAt: agents.deletedAt })
              .from(agents)
              .where(inArray(agents.id, agentIds as AgentId[]))
          : [];
      const names: SpendNames = {
        workspaces: new Map(wsRows.map((w) => [w.id, { name: w.name, archived: !!w.archivedAt }])),
        agents: new Map(agentRows.map((a) => [a.id, { name: a.name, deleted: !!a.deletedAt }])),
      };
      return summariseSpend({
        rows,
        names,
        days: parsed.days,
        from,
        to: today,
        timeZone,
        workspaceId,
      });
    }),
  );
}

export interface SpendRollup {
  from: string;
  to: string;
  rows: number;
}

const rollupActor = { kind: 'system', id: 'usage.rollup', label: 'Usage count' };

/**
 * Rewrites the organisation's `spend_daily` rows for the last SPEND_ROLLUP_DAYS local days, or
 * the last SPEND_BACKFILL_DAYS when it has none yet. Called by the nightly `usage.rollup_org` job
 * after the usage counters; idempotent, so a retried or repeated run writes the same rows.
 */
export async function rollupOrgSpend(orgId: string, now: Date): Promise<SpendRollup | null> {
  if (!isId('org', orgId)) return null;
  const base: TenantCtx = { orgId, workspaceIds: [], actor: rollupActor };
  return span('spend.rollup_org', { orgId }, async () => {
    const ids = await withTenant(base, async (tx) =>
      (
        await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.orgId, orgId))
      ).map((row) => row.id),
    );
    if (ids.length === 0) return null;
    const tenant: TenantCtx = { ...base, workspaceIds: ids };
    return withTenant(tenant, async (tx) => {
      const timeZone = await orgTimeZone(tx, orgId);
      const today = dayInTimeZone(now, timeZone);
      const [existing] = await tx
        .select({ day: spendDaily.day })
        .from(spendDaily)
        .where(eq(spendDaily.orgId, orgId))
        .limit(1);
      const from = addDays(today, -((existing ? SPEND_ROLLUP_DAYS : SPEND_BACKFILL_DAYS) - 1));
      const rows = await liveSpendRows(tx, { workspaceIds: ids, timeZone, from, to: today });
      await tx
        .delete(spendDaily)
        .where(and(eq(spendDaily.orgId, orgId), gte(spendDaily.day, from)));
      const computedAt = now.toISOString();
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        await tx.insert(spendDaily).values(
          rows.slice(i, i + INSERT_BATCH).map((row) => ({
            orgId,
            workspaceId: row.workspaceId as WorkspaceId,
            day: row.day,
            agentId: row.agentId as AgentId,
            source: row.source,
            provider: row.provider,
            model: row.model,
            calls: row.calls,
            tokensIn: row.tokensIn,
            tokensOut: row.tokensOut,
            costMicroPence: row.costMicroPence,
            computedAt,
          })),
        );
      }
      return { from, to: today, rows: rows.length };
    });
  });
}
