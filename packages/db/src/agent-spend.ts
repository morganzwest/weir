// Agent spend today (SPEC FR-22 #4, FR-47, FR-102, D-120, D-123, D-288): the cost of an agent's
// conversation turns, flow steps, "How this sounds" previews (D-232), test results and shadow runs
// (D-320) since midnight in the organisation's time zone (mon#7), in integer micro-pence (D-118).
// One definition shared by the gateway's Budget check, the turn worker's pre-check and the
// console's usage, so they can never disagree. Runs inside the caller's withTenant() transaction
// (RLS scopes every row).

import { sql } from 'drizzle-orm';
import type { Tx } from './client';
import type { AgentId, OrgId, WorkspaceId } from './ids';

export interface AgentSpendToday {
  /** Integer micro-pence (1p = 1,000,000). */
  spentMicroPence: number;
  /** Turns that ran today (skipped turns excluded). */
  turns: number;
  /** Agent steps in flow runs today. */
  steps: number;
}

export interface AgentSpendQuery {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  agentIds: readonly AgentId[];
  /** The injected clock's reading: "today" is the calendar day it falls on. */
  now: Date;
}

const ZERO: AgentSpendToday = { spentMicroPence: 0, turns: 0, steps: 0 };

/** Spend today per agent; every requested agent has an entry (zero when idle). */
export async function agentSpendToday(
  tx: Tx,
  query: AgentSpendQuery,
): Promise<Map<AgentId, AgentSpendToday>> {
  const spend = new Map<AgentId, AgentSpendToday>();
  for (const id of query.agentIds) spend.set(id, { ...ZERO });
  if (query.agentIds.length === 0) return spend;
  const ids = [...query.agentIds];
  const nowIso = query.now.toISOString();
  const result = await tx.execute<{
    agent_id: string;
    cost: string;
    turns: number;
    steps: number;
  }>(sql`
    with day as (
      select (date_trunc('day', ${nowIso}::timestamptz at time zone o.time_zone)
              at time zone o.time_zone) as start
        from organisations o
       where o.id = ${query.orgId}
    ),
    usage as (
      select s.agent->>'agentId' as agent_id,
             coalesce(sum((s.agent->>'costMicroPence')::bigint), 0) as cost,
             0 as turns,
             count(*) as steps
        from steps s, day
       where s.workspace_id = ${query.workspaceId}
         and s.type = 'agent'
         and s.agent->>'agentId' = any(${sql.param(ids)}::text[])
         and s.created_at >= day.start
       group by 1
      union all
      select t.agent_id,
             coalesce(sum(t.cost_micro_pence), 0) as cost,
             count(*) filter (where t.action is distinct from 'skipped') as turns,
             0 as steps
        from agent_turns t, day
       where t.workspace_id = ${query.workspaceId}
         and t.agent_id = any(${sql.param(ids)}::text[])
         and t.created_at >= day.start
       group by 1
      union all
      select p.agent_id,
             coalesce(sum(p.cost_micro_pence), 0) as cost,
             0 as turns,
             0 as steps
        from agent_previews p, day
       where p.workspace_id = ${query.workspaceId}
         and p.agent_id = any(${sql.param(ids)}::text[])
         and p.created_at >= day.start
       group by 1
      union all
      -- D-288: test runs spend the agent's budget too (by when each test finished).
      select r.agent_id,
             coalesce(sum(r.cost_micro_pence), 0) as cost,
             0 as turns,
             0 as steps
        from agent_test_results r, day
       where r.workspace_id = ${query.workspaceId}
         and r.agent_id = any(${sql.param(ids)}::text[])
         and r.ended_at >= day.start
       group by 1
      union all
      -- D-320: shadow runs too (the cost so far of runs started today, by the engine's clock).
      select h.agent_id,
             coalesce(sum(h.cost_micro_pence), 0) as cost,
             0 as turns,
             0 as steps
        from shadow_runs h, day
       where h.workspace_id = ${query.workspaceId}
         and h.agent_id = any(${sql.param(ids)}::text[])
         and coalesce(h.started_at, h.created_at) >= day.start
       group by 1
    )
    select agent_id, sum(cost)::text as cost, sum(turns)::int as turns, sum(steps)::int as steps
      from usage
     group by agent_id`);
  for (const row of result.rows) {
    spend.set(row.agent_id as AgentId, {
      spentMicroPence: Number(row.cost),
      turns: row.turns,
      steps: row.steps,
    });
  }
  return spend;
}
