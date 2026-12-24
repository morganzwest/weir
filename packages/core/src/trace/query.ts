// The causation trace of one correlation for the event sheet and the run page (T2.9, SPEC FR-26,
// FR-78, prototype main-pages.md §4.3, D-109): the correlation's events and runs, read in one
// withTenant() transaction (RLS, SEC-01) and nested by build.ts. Needs `events:read` and
// `runs:read` (SPEC §2.1). Agent turns (T3.8, D-123) nest under the event they answered, and the
// contract events they published under them (`meta.viaTurn`).

import { authorize } from '@weir/auth/authz';
import { type CorrelationId, isId, schema, withTenant } from '@weir/db';
import { eventMetaSchema, eventSourceSchema, NotFound } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { EventsReader } from '../events/query';
import {
  buildCausationTrace,
  type TraceEventInput,
  type TraceNode,
  type TraceRunInput,
  type TraceTurnInput,
  traceTurnOutcome,
} from './build';

// Kept here too for callers that read the trace (the function is pure, so it lives in build.ts).
export { traceTurnOutcome };

const { agents, agentTurns, events, runs, flows } = schema;

/**
 * Rows read per kind: a correlation is one conversation or one business case, far below this in
 * practice. A runaway chain (loop detection off) is cut from its origin, so the start is kept.
 */
const TRACE_ROW_LIMIT = 500;

export interface CausationTrace {
  correlationId: string;
  /** Roots in time order; see build.ts for the nesting. */
  nodes: TraceNode[];
  /** TRACE_ROW_LIMIT when the chain has more events or runs (only the oldest are shown), else null. */
  truncatedAt: number | null;
}

const NOT_FOUND = 'Correlation not found.';

/** Every event and run sharing `correlationId`, nested by cause. Throws NotFound when no event, run or
 * turn in the workspace carries the correlation (D-177). */
export async function getCausationTrace(
  reader: EventsReader,
  correlationId: string,
): Promise<CausationTrace> {
  authorize(reader, 'events:read');
  authorize(reader, 'runs:read');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  if (!isId('cor', correlationId)) throw new NotFound(NOT_FOUND);
  const correlation = correlationId as CorrelationId;

  return span(
    'trace.get',
    { orgId: reader.tenant.orgId, workspaceId, correlationId: correlation },
    () =>
      withTenant(reader.tenant, async (tx) => {
        // Both reads use the (workspace_id, correlation_id) indexes.
        const eventRows = await tx
          .select({
            id: events.id,
            ts: events.ts,
            name: events.name,
            status: events.status,
            source: events.source,
            causationId: events.causationId,
            test: events.test,
            meta: events.meta,
          })
          .from(events)
          .where(and(eq(events.workspaceId, workspaceId), eq(events.correlationId, correlation)))
          .orderBy(asc(events.ts), asc(events.id))
          .limit(TRACE_ROW_LIMIT + 1);
        const runRows = await tx
          .select({
            id: runs.id,
            eventId: runs.eventId,
            flowId: runs.flowId,
            flowName: flows.name,
            flowVersion: runs.flowVersion,
            draftRevision: runs.draftRevision,
            status: runs.status,
            test: runs.test,
            createdAt: runs.createdAt,
          })
          .from(runs)
          .innerJoin(flows, eq(flows.id, runs.flowId))
          .where(and(eq(runs.workspaceId, workspaceId), eq(runs.correlationId, correlation)))
          .orderBy(asc(runs.createdAt), asc(runs.id))
          .limit(TRACE_ROW_LIMIT + 1);

        const turnRows = await tx
          .select({
            id: agentTurns.id,
            eventId: agentTurns.eventId,
            agentId: agentTurns.agentId,
            agentName: agents.name,
            status: agentTurns.status,
            action: agentTurns.action,
            retrievedChunks: sql<number>`(select count(*)::int from jsonb_array_elements(${agentTurns.retrieved}) r where r->>'kind' = 'chunk')`,
            createdAt: agentTurns.createdAt,
          })
          .from(agentTurns)
          .innerJoin(agents, eq(agents.id, agentTurns.agentId))
          .where(
            and(eq(agentTurns.workspaceId, workspaceId), eq(agentTurns.correlationId, correlation)),
          )
          .orderBy(asc(agentTurns.createdAt), asc(agentTurns.id))
          .limit(TRACE_ROW_LIMIT + 1);

        // D-177: a correlation with nothing in this workspace (unknown, or another tenant's) is
        // not found, the same answer as a malformed ID.
        if (eventRows.length === 0 && runRows.length === 0 && turnRows.length === 0) {
          throw new NotFound(NOT_FOUND);
        }
        const truncated =
          eventRows.length > TRACE_ROW_LIMIT ||
          runRows.length > TRACE_ROW_LIMIT ||
          turnRows.length > TRACE_ROW_LIMIT;
        // CONVENTIONS §6: JSONB is parsed at the service boundary.
        const traceEvents: TraceEventInput[] = eventRows.slice(0, TRACE_ROW_LIMIT).map((row) => {
          const source = eventSourceSchema.parse(row.source);
          const meta = eventMetaSchema.parse(row.meta);
          return {
            id: row.id,
            ts: row.ts,
            name: row.name,
            status: row.status,
            source: { kind: source.kind, label: source.label },
            causationId: row.causationId,
            test: row.test,
            meta: { fromRun: meta.fromRun, viaTurn: meta.viaTurn, replayOf: meta.replayOf },
          };
        });
        const traceRuns: TraceRunInput[] = runRows.slice(0, TRACE_ROW_LIMIT);
        const traceTurns: TraceTurnInput[] = turnRows.slice(0, TRACE_ROW_LIMIT).map((row) => ({
          id: row.id,
          eventId: row.eventId,
          agentId: row.agentId,
          agentName: row.agentName,
          outcome: traceTurnOutcome(row),
          ts: row.createdAt,
        }));
        return {
          correlationId: correlation,
          nodes: buildCausationTrace({ events: traceEvents, runs: traceRuns, turns: traceTurns }),
          truncatedAt: truncated ? TRACE_ROW_LIMIT : null,
        };
      }),
  );
}
