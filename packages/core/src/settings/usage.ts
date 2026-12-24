// Usage counters (T7.9, SPEC FR-120, §10 `usage_counters`, D-159). The nightly `usage.rollup`
// job sends one `usage.rollup_org` job per organisation; each recounts the current and the
// previous calendar month (in the organisation's time zone) from the source tables and upserts
// `usage_counters`, so a late row or a failed night is corrected by the next run. Everything runs
// inside withTenant() for that organisation and all of its workspaces.
//
// Definitions: events received (accepted or blocked) without test traffic; runs created without
// test runs; steps of those runs that executed (memoised replays excluded); tokens of those runs
// plus agent turns, "How this sounds" previews (D-232) and MCP tool summaries (D-305); ledger
// storage = the stored size of every ledger entry of the organisation.

import {
  isId,
  type OrgId,
  organisations,
  retentionWorkspaces,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { span } from '@weir/telemetry';
import { eq, sql } from 'drizzle-orm';

const { usageCounters } = schema;

/** `YYYY-MM` of `now` in `timeZone` (an unknown zone counts in UTC). */
export function currentUsagePeriod(now: Date, timeZone: string): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(now);
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
    }).formatToParts(now);
  }
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${year}-${month}`;
}

export interface UsageCounts {
  period: string;
  events: number;
  runs: number;
  steps: number;
  tokens: number;
  ledgerBytes: number;
}

export interface UsageRollupTarget {
  orgId: OrgId;
}

/** Every organisation that has a workspace, for the nightly job (IDs only). */
export async function usageRollupTargets(): Promise<UsageRollupTarget[]> {
  const rows = await retentionWorkspaces();
  return [...new Set(rows.map((row) => row.orgId))].map((orgId) => ({ orgId }));
}

const systemActor = { kind: 'system', id: 'usage.rollup', label: 'Usage count' };

const num = (value: unknown): number => {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Recounts the organisation's usage for the month of `now` and the month before (organisation
 * time zone) and upserts both rows. Returns the counts written, newest month first.
 */
export async function rollupOrgUsage(orgId: string, now: Date): Promise<UsageCounts[]> {
  if (!isId('org', orgId)) return [];
  const base: TenantCtx = { orgId, workspaceIds: [], actor: systemActor };
  return span('usage.rollup_org', { orgId }, async () => {
    const { ids, timeZone } = await withTenant(base, async (tx) => {
      const rows = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.orgId, orgId));
      const [org] = await tx
        .select({ timeZone: organisations.timeZone })
        .from(organisations)
        .where(eq(organisations.id, orgId));
      return { ids: rows.map((row) => row.id), timeZone: org?.timeZone ?? 'UTC' };
    });
    if (ids.length === 0) return [];
    const tenant: TenantCtx = { ...base, workspaceIds: ids as WorkspaceId[] };
    const at = now.toISOString();
    return withTenant(tenant, async (tx) => {
      const wsList = sql`string_to_array(${ids.join(',')}, ',')`;
      const ledger = await tx.execute<{ bytes: string | null }>(
        sql`select coalesce(sum(pg_column_size(l.*)), 0)::bigint as bytes
              from ledger_entries l where l.workspace_id = any(${wsList})`,
      );
      const ledgerBytes = num(ledger.rows[0]?.bytes);
      const results: UsageCounts[] = [];
      for (const back of [0, 1]) {
        const result = await tx.execute<{
          period: string;
          events: string;
          runs: string;
          steps: string;
          run_tokens: string;
          turn_tokens: string;
        }>(sql`
          with local as (
            select date_trunc('month', (${at}::timestamptz at time zone ${timeZone}))
                   - make_interval(months => ${back}::int) as start_local
          ), bounds as (
            select to_char(start_local, 'YYYY-MM') as period,
                   start_local at time zone ${timeZone} as start_at,
                   (start_local + interval '1 month') at time zone ${timeZone} as end_at
              from local
          ), period_runs as (
            select r.id, r.tokens from runs r, bounds b
             where r.workspace_id = any(${wsList}) and not r.test
               and r.created_at >= b.start_at and r.created_at < b.end_at
          )
          select b.period,
            (select count(*) from events e
              where e.workspace_id = any(${wsList}) and not e.test
                and e.ts >= b.start_at and e.ts < b.end_at) as events,
            (select count(*) from period_runs) as runs,
            (select count(*) from steps s join period_runs pr on pr.id = s.run_id
              where s.workspace_id = any(${wsList}) and not s.memoised) as steps,
            (select coalesce(sum(tokens), 0) from period_runs) as run_tokens,
            (select coalesce(sum(t.tokens_in + t.tokens_out), 0) from agent_turns t
              where t.workspace_id = any(${wsList})
                and t.created_at >= b.start_at and t.created_at < b.end_at)
            -- D-232: "How this sounds" previews are model usage too.
            + (select coalesce(sum(p.tokens_in + p.tokens_out), 0) from agent_previews p
              where p.workspace_id = any(${wsList})
                and p.created_at >= b.start_at and p.created_at < b.end_at)
            -- D-305: MCP tool summaries are model usage too (no agent, so not in spend).
            + (select coalesce(sum(m.summary_tokens_in + m.summary_tokens_out), 0) from mcp_tools m
              where m.workspace_id = any(${wsList}) and m.summarised_at is not null
                and m.summarised_at >= b.start_at and m.summarised_at < b.end_at) as turn_tokens
          from bounds b`);
        const row = result.rows[0];
        if (!row) continue;
        const counts: UsageCounts = {
          period: row.period,
          events: num(row.events),
          runs: num(row.runs),
          steps: num(row.steps),
          tokens: num(row.run_tokens) + num(row.turn_tokens),
          ledgerBytes,
        };
        await tx
          .insert(usageCounters)
          .values({ orgId, ...counts, computedAt: at })
          .onConflictDoUpdate({
            target: [usageCounters.orgId, usageCounters.period],
            set: {
              events: counts.events,
              runs: counts.runs,
              steps: counts.steps,
              tokens: counts.tokens,
              // The previous month keeps the storage figure it ended with.
              ledgerBytes: back === 0 ? counts.ledgerBytes : sql`${usageCounters.ledgerBytes}`,
              computedAt: at,
            },
          });
        results.push(counts);
      }
      return results;
    });
  });
}
