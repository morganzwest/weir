// Command palette search (T6.5, SPEC FR-123, prototype shell-core.md §3.8, D-147): flows,
// agents, contracts, runs and events of one workspace by name, ID or correlation ID. One read-only
// transaction in withTenant() (RLS, SEC-01), scoped to the request's workspace. Groups the caller's
// role may not read are left out rather than refused (`can`, SPEC §2.1), so the palette never shows
// what the pages would not.

import { can } from '@weir/auth/authz';
import { schema, type TenantCtx, type WorkspaceId, withTenant } from '@weir/db';
import { likeContains, NotFound } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, gte, ilike, inArray, isNull, or, sql } from 'drizzle-orm';

const { flows, flowTriggers, agents, contracts, runs, events } = schema;

/** Who searches: the tenant context and role of the console request (D-88). */
export interface PaletteSearchReader {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
}

export interface PaletteSearchResults {
  flows: { id: string; name: string; version: number | null }[];
  agents: { id: string; name: string; model: string }[];
  contracts: { id: string; name: string; version: number }[];
  runs: { id: string; flowName: string }[];
  events: { id: string; name: string }[];
}

/** Longest query searched; longer input is cut (it matches nothing a person would type anyway). */
const PALETTE_QUERY_MAX = 100;
/** Most flows, agents or contracts returned per group. */
const PALETTE_DEFINITION_LIMIT = 10;
/** Most runs or events returned per group, and the query length they need (prototype §3.8). */
const PALETTE_ACTIVITY_LIMIT = 6;
const PALETTE_ACTIVITY_MIN_QUERY = 2;
/** How far back runs and events are matched by name or partial ID (exact IDs have no limit). */
const PALETTE_RECENT_DAYS = 7;

/**
 * The TypeID prefix a query starts with (`flw_…` gives `flw`), or null for plain text. IDs are
 * random, so an arbitrary substring of one is noise ("ref" inside `flw_…REFwv…`): IDs match only
 * when the query looks like one, and then from the start.
 */
function idPrefixOf(query: string): string | null {
  const match = /^([a-z]+)_/i.exec(query);
  return match?.[1] ? match[1].toLowerCase() : null;
}

/** Exact matches first, then recent text matches, without duplicates, at most the group limit. */
function mergeNewest<T extends { id: string }>(exact: T[], recent: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of [...exact, ...recent]) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out.slice(0, PALETTE_ACTIVITY_LIMIT);
}

const EMPTY_PALETTE_RESULTS: PaletteSearchResults = {
  flows: [],
  agents: [],
  contracts: [],
  runs: [],
  events: [],
};

/**
 * Case-insensitive substring search on names, newest first in each group; IDs match by prefix
 * only when the query starts with their type prefix. Runs and events also match an exact
 * ID or correlation ID at any age and text only within PALETTE_RECENT_DAYS. An empty query returns
 * nothing: the palette then shows only pages and actions.
 */
export async function searchPalette(
  reader: PaletteSearchReader,
  rawQuery: string,
): Promise<PaletteSearchResults> {
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const query = rawQuery.trim().slice(0, PALETTE_QUERY_MAX);
  if (query === '') return EMPTY_PALETTE_RESULTS;
  const pattern = likeContains(query);
  // `ilike 'flw_01m9%'`: the literal query (wildcards escaped) as a prefix.
  const idPattern = pattern.slice(1);
  const prefix = idPrefixOf(query);
  /** The ID condition for a table whose IDs carry `type`, or undefined when it cannot match. */
  const idMatch = (type: string, column: Parameters<typeof ilike>[0]) =>
    prefix === type ? ilike(column, idPattern) : undefined;
  const activity = query.length >= PALETTE_ACTIVITY_MIN_QUERY;
  const readRuns = activity && can(reader, 'runs:read');
  const readEvents = activity && can(reader, 'events:read');

  return span(
    'palette.search',
    { orgId: reader.tenant.orgId, workspaceId, queryLength: query.length },
    () =>
      withTenant(reader.tenant, async (tx) => {
        const flowRows = await tx
          .select({ id: flows.id, name: flows.name, version: flows.currentVersion })
          .from(flows)
          .leftJoin(flowTriggers, eq(flowTriggers.flowId, flows.id))
          .where(
            and(
              eq(flows.workspaceId, workspaceId),
              isNull(flows.deletedAt),
              or(
                ilike(flows.name, pattern),
                idMatch('flw', flows.id),
                ilike(
                  sql`coalesce(${flowTriggers.name}, ${flows.draft} #>> '{trigger,name}', '')`,
                  pattern,
                ),
              ),
            ),
          )
          .orderBy(desc(flows.updatedAt), desc(flows.id))
          .limit(PALETTE_DEFINITION_LIMIT);

        const agentRows = await tx
          // D-257: a Jev has no model; it shows as "Jev".
          .select({
            id: agents.id,
            name: agents.name,
            model: sql<string>`coalesce(${agents.model}, 'Jev')`,
          })
          .from(agents)
          .where(
            and(
              eq(agents.workspaceId, workspaceId),
              isNull(agents.deletedAt),
              or(ilike(agents.name, pattern), idMatch('ag', agents.id)),
            ),
          )
          .orderBy(agents.name, agents.id)
          .limit(PALETTE_DEFINITION_LIMIT);

        const contractRows = await tx
          .select({ id: contracts.id, name: contracts.name, version: contracts.currentVersion })
          .from(contracts)
          .where(
            and(
              eq(contracts.workspaceId, workspaceId),
              or(ilike(contracts.name, pattern), idMatch('ctr', contracts.id)),
            ),
          )
          .orderBy(contracts.name, contracts.id)
          .limit(PALETTE_DEFINITION_LIMIT);

        // Runs and events grow without bound, so they are matched in two indexed ways only: an
        // exact run, event or correlation ID (primary keys and the correlation indexes), and name
        // or partial-ID text within the recent window (newest-first index, bounded scan; D-155).
        const recent = sql`now() - make_interval(days => ${PALETTE_RECENT_DAYS})`;
        const exactIds = [...new Set([query, query.toLowerCase()])];

        const runSelect = () =>
          tx
            .select({ id: runs.id, flowName: flows.name })
            .from(runs)
            .innerJoin(flows, eq(flows.id, runs.flowId));
        const runRows = readRuns
          ? mergeNewest(
              await runSelect()
                .where(
                  and(
                    eq(runs.workspaceId, workspaceId),
                    or(
                      inArray(runs.id, exactIds as never[]),
                      inArray(runs.correlationId, exactIds as never[]),
                    ),
                  ),
                )
                .orderBy(desc(runs.createdAt), desc(runs.id))
                .limit(PALETTE_ACTIVITY_LIMIT),
              await runSelect()
                .where(
                  and(
                    eq(runs.workspaceId, workspaceId),
                    gte(runs.createdAt, recent),
                    or(idMatch('run', runs.id), ilike(flows.name, pattern)),
                  ),
                )
                .orderBy(desc(runs.createdAt), desc(runs.id))
                .limit(PALETTE_ACTIVITY_LIMIT),
            )
          : [];

        const eventSelect = () => tx.select({ id: events.id, name: events.name }).from(events);
        const eventRows = readEvents
          ? mergeNewest(
              await eventSelect()
                .where(
                  and(
                    eq(events.workspaceId, workspaceId),
                    or(
                      inArray(events.id, exactIds as never[]),
                      inArray(events.correlationId, exactIds as never[]),
                    ),
                  ),
                )
                .orderBy(desc(events.ts), desc(events.id))
                .limit(PALETTE_ACTIVITY_LIMIT),
              await eventSelect()
                .where(
                  and(
                    eq(events.workspaceId, workspaceId),
                    gte(events.ts, recent),
                    or(idMatch('evt', events.id), ilike(events.name, pattern)),
                  ),
                )
                .orderBy(desc(events.ts), desc(events.id))
                .limit(PALETTE_ACTIVITY_LIMIT),
            )
          : [];

        return {
          flows: flowRows,
          agents: agentRows,
          contracts: contractRows,
          runs: runRows,
          events: eventRows,
        };
      }),
  );
}
