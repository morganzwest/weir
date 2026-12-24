// Reading events for the console's Events page (SPEC FR-26, CONVENTIONS §6, D-93): the
// newest-first list with filters and (ts, id) cursor pagination, newer rows for the live stream,
// capped counts for the status tabs and the paused banner, the workspace's distinct event names,
// and one event with what its sheet needs. Every read runs in withTenant() for the caller's
// organisation and workspace (RLS, SEC-01) and needs `events:read` (SPEC §2.1).

import { authorize } from '@weir/auth/authz';
import {
  type EventId,
  isId,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { getPolicy } from '@weir/gateway';
import {
  EVENT_COUNT_CAP,
  EVENT_NAMES_MAX,
  EVENT_PAGE_SIZE,
  type EventCursor,
  type EventListFilters,
  type EventSource,
  type EventStatus,
  eventCursorSchema,
  eventListFiltersSchema,
  eventSourceSchema,
  likeContains,
  NotFound,
  sourceKindsFor,
  ValidationFailed,
  type WeirEvent,
  weirEventSchema,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { type TraceTurnOutcome, traceTurnOutcome } from '../trace/build';

const { events } = schema;

/** Who reads: the tenant context and role of the console request (D-88). */
export interface EventsReader {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
}

/** One row of the Events table. */
export interface EventListItem {
  id: string;
  ts: string;
  name: string;
  source: EventSource;
  correlationId: string;
  hop: number;
  status: EventStatus;
  test: boolean;
  /** The replayed event's ID when this is a replay (FR-25). */
  replayOf: string | null;
  /** Runs the event started (Triggered column, D-105). */
  runCount: number;
  /** An agent took a turn on the event: the Triggered column's agent badge when no run started. */
  agentTurn: boolean;
}

export interface EventPage {
  /** Newest first. */
  items: EventListItem[];
  /** Pass back to get the next page; null when this page is the last. */
  nextCursor: EventCursor | null;
  /** Matching rows after this page, counted up to EVENT_COUNT_CAP + 1 (more means "10,000+"). */
  remaining: number;
}

export interface EventCounts {
  all: number;
  accepted: number;
  blocked: number;
}

/** A run the event started, for the sheet's "What it triggered" (D-105). */
export interface EventTriggeredRun {
  id: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: string;
}

/** An agent turn the event started, for the sheet's "What it triggered" (prototype §4.1). */
export interface EventTriggeredTurn {
  id: string;
  agentId: string;
  agentName: string;
  /** Worded as in the causation trace (D-123). */
  outcome: TraceTurnOutcome;
  /** The contract the agent called or was blocked calling. */
  contractName: string | null;
  /** The reply, cut to REPLY_PREVIEW_MAX characters plus an ellipsis. Personal data: shown, never logged. */
  reply: string | null;
}

/** A matching flow the router did not start (D-15, D-103): "Skipped: duplicate of {runId}". */
export interface EventRouteSkip {
  flowName: string;
  duplicateOf: string;
}

export interface EventDetail {
  event: WeirEvent;
  /**
   * What the event started, oldest first: runs, then agent turns, then the flows skipped as
   * duplicates. `agentPending` is true when an active agent subscribes to the name but no turn is
   * stored yet ("An agent turn is being prepared…").
   */
  triggered: {
    runs: EventTriggeredRun[];
    turns: EventTriggeredTurn[];
    skips: EventRouteSkip[];
    agentPending: boolean;
  };
  /** The causing event, when it is still stored in this workspace. */
  cause: { id: string; name: string } | null;
  /**
   * The hop limit for "Hop {hop} of {max}": the one recorded by the event's Hop limit check, so the
   * row agrees with the checks table; the workspace's current limit only when no check recorded it.
   */
  maxHops: number;
}

/** What listens to an event name, for the send dialog's live hint (prototype §2). */
export interface EventListener {
  name: string;
  /** The active contract of that name: its live version and risk tier. */
  contract: { version: number; risk: 'low' | 'medium' | 'high' } | null;
  /** Active flows the name triggers, by name, sorted. */
  flows: string[];
}

export interface ListEventsInput {
  filters: EventListFilters;
  /** Rows strictly older than this position. */
  cursor?: EventCursor | null | undefined;
  /** Rows at or before this position only: the paused view's cut-off (FR-26, D-96). */
  until?: EventCursor | null | undefined;
  /** 1..EVENT_PAGE_SIZE, default EVENT_PAGE_SIZE. */
  limit?: number | undefined;
}

export interface NewerEventsInput {
  filters: EventListFilters;
  /** Rows strictly newer than this position. */
  after: EventCursor;
}

const listColumns = {
  id: events.id,
  ts: events.ts,
  name: events.name,
  source: events.source,
  correlationId: events.correlationId,
  hop: events.hop,
  status: events.status,
  test: events.test,
  meta: events.meta,
  // Qualified by hand: in a single-table select Drizzle writes columns without their table.
  runCount: sql<number>`(select count(*)::int from ${schema.runs} r where r.event_id = "events"."id")`,
  agentTurn: sql<boolean>`exists (select 1 from ${schema.agentTurns} t where t.workspace_id = "events"."workspace_id" and t.event_id = "events"."id")`,
};

type ListRow = {
  id: string;
  ts: string;
  name: string;
  source: unknown;
  correlationId: string;
  hop: number;
  status: EventStatus;
  test: boolean;
  meta: { replayOf?: string | undefined };
  runCount: number;
  agentTurn: boolean;
};

function toItem(row: ListRow): EventListItem {
  return {
    id: row.id,
    ts: row.ts,
    name: row.name,
    // CONVENTIONS §6: JSONB is parsed at the service boundary.
    source: eventSourceSchema.parse(row.source),
    correlationId: row.correlationId,
    hop: row.hop,
    status: row.status,
    test: row.test,
    replayOf: row.meta.replayOf ?? null,
    runCount: Number(row.runCount),
    agentTurn: row.agentTurn === true,
  };
}

function invalid(path: string, message: string): ValidationFailed {
  return new ValidationFailed('The event list request is not valid.', [{ path, message }]);
}

function parseFilters(filters: EventListFilters): EventListFilters {
  const parsed = eventListFiltersSchema.safeParse(filters);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw invalid(`filters.${issue?.path.join('.') ?? ''}`, issue?.message ?? 'Invalid filters');
  }
  return parsed.data;
}

function parseCursor(cursor: unknown, path: string): EventCursor {
  const parsed = eventCursorSchema.safeParse(cursor);
  if (!parsed.success) throw invalid(path, 'Expected a cursor from an earlier page');
  return parsed.data;
}

/** The SQL conditions for the workspace and the filters (no cursor). */
function filterConditions(workspaceId: WorkspaceId, filters: EventListFilters): SQL[] {
  const conditions: SQL[] = [eq(events.workspaceId, workspaceId)];
  if (filters.status !== 'all') conditions.push(eq(events.status, filters.status));
  if (filters.name) conditions.push(eq(events.name, filters.name));
  const kinds = sourceKindsFor(filters.source);
  if (kinds) conditions.push(inArray(sql`${events.source}->>'kind'`, [...kinds]));
  if (filters.q) {
    // Literal, case-insensitive substring across ID, name, correlation, payload and reason
    // (prototype main-pages.md §4). A bounded scan of one workspace; see D-93.
    const pattern = likeContains(filters.q);
    conditions.push(sql`(
      ${events.id} ilike ${pattern} escape '\\'
      or ${events.name} ilike ${pattern} escape '\\'
      or ${events.correlationId} ilike ${pattern} escape '\\'
      or ${events.data}::text ilike ${pattern} escape '\\'
      or coalesce(${events.reason}, '') ilike ${pattern} escape '\\'
    )`);
  }
  return conditions;
}

const olderThan = (cursor: EventCursor) =>
  sql`(${events.ts}, ${events.id}) < (${cursor.ts}::timestamptz, ${cursor.id})`;
const newerThan = (cursor: EventCursor) =>
  sql`(${events.ts}, ${events.id}) > (${cursor.ts}::timestamptz, ${cursor.id})`;
const notAfter = (until: EventCursor) =>
  sql`(${events.ts}, ${events.id}) <= (${until.ts}::timestamptz, ${until.id})`;

/** Sorts before every event: the pause cut-off of a workspace with no events yet (D-96). */
export const BEFORE_ANY_EVENT: EventCursor = {
  ts: '1970-01-01T00:00:00.000Z',
  id: 'evt_00000000000000000000000000',
};

/** Counts rows matching `where`, stopping at EVENT_COUNT_CAP + 1. */
async function cappedCount(tx: Tx, where: SQL | undefined): Promise<number> {
  const result = await tx.execute<{ n: number }>(sql`
    select count(*)::int as n from (
      select 1 from ${events} where ${where ?? sql`true`} limit ${EVENT_COUNT_CAP + 1}
    ) matching`);
  return result.rows[0]?.n ?? 0;
}

function readContext(reader: EventsReader): WorkspaceId {
  authorize(reader, 'events:read');
  const workspaceId = reader.workspace.id;
  if (!reader.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

const spanAttributes = (reader: EventsReader) => ({
  orgId: reader.tenant.orgId,
  workspaceId: reader.workspace.id,
});

/** One page of the newest-first list (FR-26). */
export async function listEvents(reader: EventsReader, input: ListEventsInput): Promise<EventPage> {
  const workspaceId = readContext(reader);
  const filters = parseFilters(input.filters);
  const cursor = input.cursor ? parseCursor(input.cursor, 'cursor') : null;
  const until = input.until ? parseCursor(input.until, 'until') : null;
  const limit = input.limit ?? EVENT_PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENT_PAGE_SIZE) {
    throw invalid('limit', `Expected a whole number from 1 to ${EVENT_PAGE_SIZE}`);
  }

  return span('events.list', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const base = filterConditions(workspaceId, filters);
      if (until) base.push(notAfter(until));
      const pageWhere = and(...base, ...(cursor ? [olderThan(cursor)] : []));
      const rows = await tx
        .select(listColumns)
        .from(events)
        .where(pageWhere)
        .orderBy(desc(events.ts), desc(events.id))
        .limit(limit);
      const items = (rows as ListRow[]).map(toItem);
      const last = items.at(-1);
      const remaining =
        items.length < limit || !last
          ? 0
          : await cappedCount(tx, and(...base, olderThan({ ts: last.ts, id: last.id })));
      return {
        items,
        nextCursor: remaining > 0 && last ? { ts: last.ts, id: last.id } : null,
        remaining,
      };
    }),
  );
}

/**
 * Matching rows newer than `after`, newest first, at most EVENT_PAGE_SIZE. `more` is true when
 * even more arrived: the caller reloads the first page instead of patching (the live list).
 */
export async function listNewerEvents(
  reader: EventsReader,
  input: NewerEventsInput,
): Promise<{ items: EventListItem[]; more: boolean }> {
  const workspaceId = readContext(reader);
  const filters = parseFilters(input.filters);
  const after = parseCursor(input.after, 'after');
  return span('events.list_newer', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const rows = await tx
        .select(listColumns)
        .from(events)
        .where(and(...filterConditions(workspaceId, filters), newerThan(after)))
        .orderBy(asc(events.ts), asc(events.id))
        .limit(EVENT_PAGE_SIZE + 1);
      const more = rows.length > EVENT_PAGE_SIZE;
      const items = (rows as ListRow[]).slice(0, EVENT_PAGE_SIZE).map(toItem).reverse();
      return { items, more };
    }),
  );
}

/** Status tab counts of the whole workspace, unfiltered (prototype), each capped. */
export async function countEvents(
  reader: EventsReader,
  options: { until?: EventCursor | null | undefined } = {},
): Promise<EventCounts> {
  const workspaceId = readContext(reader);
  const until = options.until ? parseCursor(options.until, 'until') : null;
  return span('events.count', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const base = [eq(events.workspaceId, workspaceId), ...(until ? [notAfter(until)] : [])];
      // One query: every count stops at EVENT_COUNT_CAP + 1 ("10,000+"), so a capped subquery per
      // status keeps the read bounded while each tab can still reach its own cap.
      const capped = (where: SQL | undefined) => sql`(select count(*)::int from (
          select 1 from ${events} where ${where ?? sql`true`} limit ${EVENT_COUNT_CAP + 1}
        ) matching)`;
      const result = await tx.execute<{ all: number; accepted: number; blocked: number }>(sql`select
          ${capped(and(...base))} as "all",
          ${capped(and(...base, eq(events.status, 'accepted')))} as "accepted",
          ${capped(and(...base, eq(events.status, 'blocked')))} as "blocked"`);
      const row = result.rows[0];
      return {
        all: Number(row?.all ?? 0),
        accepted: Number(row?.accepted ?? 0),
        blocked: Number(row?.blocked ?? 0),
      };
    }),
  );
}

/** Events of the workspace after the `since` position (the paused banner, FR-26), capped. */
export async function countEventsSince(reader: EventsReader, since: EventCursor): Promise<number> {
  const workspaceId = readContext(reader);
  const from = parseCursor(since, 'since');
  return span('events.count_since', spanAttributes(reader), () =>
    withTenant(reader.tenant, (tx) =>
      cappedCount(tx, and(eq(events.workspaceId, workspaceId), newerThan(from))),
    ),
  );
}

/**
 * The paused view's cut-off (FR-26, D-96): the position of the workspace's newest stored event,
 * or BEFORE_ANY_EVENT when it has none. Taken from the data, not a clock, so the list, the
 * counts and the banner split events at the same place whatever the browser's clock says.
 */
export async function eventPauseCutoff(reader: EventsReader): Promise<EventCursor> {
  const workspaceId = readContext(reader);
  return span('events.pause_cutoff', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const [newest] = await tx
        .select({ ts: events.ts, id: events.id })
        .from(events)
        .where(eq(events.workspaceId, workspaceId))
        .orderBy(desc(events.ts), desc(events.id))
        .limit(1);
      return newest ? { ts: newest.ts, id: newest.id } : BEFORE_ANY_EVENT;
    }),
  );
}

/**
 * The workspace's distinct event names plus its active contract names (D-93, D-115), sorted, at
 * most EVENT_NAMES_MAX. A skip scan over the (workspace_id, name, ts) index: one index probe per
 * name, however many events there are.
 */
export async function listEventNames(reader: EventsReader): Promise<string[]> {
  const workspaceId = readContext(reader);
  return span('events.names', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const result = await tx.execute<{ name: string }>(sql`
        with recursive names(name) as (
          (select ${events.name} from ${events}
            where ${events.workspaceId} = ${workspaceId}
            order by ${events.name} limit 1)
          union all
          select (select e.name from ${events} e
                   where e.workspace_id = ${workspaceId} and e.name > names.name
                   order by e.name limit 1)
            from names where names.name is not null
        )
        select name from (
          select name from names where name is not null
          union
          select c.name from ${schema.contracts} c
           where c.workspace_id = ${workspaceId} and c.status = 'active'
        ) known
        order by name limit ${EVENT_NAMES_MAX}`);
      return result.rows.map((row) => row.name);
    }),
  );
}

/**
 * What listens to each event name (prototype §2 live hint): active contracts with their version and
 * risk, and the active flows each name triggers. Sorted by name, at most EVENT_NAMES_MAX.
 */
export async function listEventListeners(reader: EventsReader): Promise<EventListener[]> {
  const workspaceId = readContext(reader);
  return span('events.listeners', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const { contracts, flowTriggers, flows } = schema;
      const contractRows = await tx
        .select({ name: contracts.name, version: contracts.currentVersion, risk: contracts.risk })
        .from(contracts)
        .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.status, 'active')))
        .orderBy(asc(contracts.name))
        .limit(EVENT_NAMES_MAX);
      const flowRows = await tx
        .select({ name: flowTriggers.name, flowName: flows.name })
        .from(flowTriggers)
        .innerJoin(flows, eq(flows.id, flowTriggers.flowId))
        .where(
          and(
            eq(flowTriggers.workspaceId, workspaceId),
            eq(flows.status, 'active'),
            isNull(flows.deletedAt),
          ),
        )
        .orderBy(asc(flowTriggers.name), asc(flows.name))
        .limit(EVENT_NAMES_MAX * 4);
      const byName = new Map<string, EventListener>();
      const entry = (name: string) => {
        let found = byName.get(name);
        if (!found) {
          found = { name, contract: null, flows: [] };
          byName.set(name, found);
        }
        return found;
      };
      for (const row of contractRows) {
        entry(row.name).contract = { version: row.version, risk: row.risk };
      }
      for (const row of flowRows) {
        const listener = entry(row.name);
        if (!listener.flows.includes(row.flowName)) listener.flows.push(row.flowName);
      }
      return [...byName.values()]
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .slice(0, EVENT_NAMES_MAX);
    }),
  );
}

/** "1 of 8" or "9 of 8 (loop detection off)" from the Hop limit check: the limit, or null. */
export function recordedHopLimit(checks: WeirEvent['checks']): number | null {
  const detail = checks.find((check) => check.k === 'Hop limit')?.d;
  const match = detail ? /^\d+ of (\d+)\b/.exec(detail) : null;
  return match?.[1] ? Number(match[1]) : null;
}

/** One event with its cause and the hop limit, or NotFound (also for malformed and foreign IDs). */
export async function getEventDetail(reader: EventsReader, id: string): Promise<EventDetail> {
  const workspaceId = readContext(reader);
  if (!isId('evt', id)) throw new NotFound('Event not found.');
  return span('events.get', spanAttributes(reader), () =>
    withTenant(reader.tenant, async (tx) => {
      const event = await findEvent(tx, workspaceId, id as EventId);
      if (!event) throw new NotFound('Event not found.');
      let cause: EventDetail['cause'] = null;
      if (event.causationId) {
        const [row] = await tx
          .select({ id: events.id, name: events.name })
          .from(events)
          .where(
            and(eq(events.workspaceId, workspaceId), eq(events.id, event.causationId as EventId)),
          )
          .limit(1);
        cause = row ?? null;
      }
      const maxHops = recordedHopLimit(event.checks) ?? (await getPolicy(tx, workspaceId)).maxHops;
      const triggered = await triggeredBy(tx, workspaceId, event);
      return { event, cause, triggered, maxHops };
    }),
  );
}

/** Runs and agent turns the event started, and flows skipped as duplicates (D-103, D-105). */
async function triggeredBy(
  tx: Tx,
  workspaceId: WorkspaceId,
  event: WeirEvent,
): Promise<EventDetail['triggered']> {
  const id = event.id as EventId;
  const { runs, routeSkips, flows, agentTurns, agents, agentSubscriptions } = schema;
  const started = await tx
    .select({
      id: runs.id,
      flowName: flows.name,
      flowVersion: runs.flowVersion,
      draftRevision: runs.draftRevision,
      status: runs.status,
    })
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.eventId, id)))
    .orderBy(asc(runs.createdAt), asc(runs.id))
    .limit(EVENT_TRIGGERED_MAX);
  const skips = await tx
    .select({ flowName: flows.name, duplicateOf: routeSkips.duplicateOf })
    .from(routeSkips)
    .innerJoin(flows, eq(flows.id, routeSkips.flowId))
    .where(and(eq(routeSkips.workspaceId, workspaceId), eq(routeSkips.eventId, id)))
    .orderBy(asc(flows.name))
    .limit(EVENT_TRIGGERED_MAX);
  const turnRows = await tx
    .select({
      id: agentTurns.id,
      agentId: agentTurns.agentId,
      agentName: agents.name,
      status: agentTurns.status,
      action: agentTurns.action,
      contractName: agentTurns.contractName,
      reply: sql<string | null>`left(${agentTurns.reply}, ${REPLY_PREVIEW_MAX + 1})`,
      retrievedChunks: sql<number>`(select count(*)::int from jsonb_array_elements(${agentTurns.retrieved}) r where r->>'kind' = 'chunk')`,
    })
    .from(agentTurns)
    .innerJoin(agents, eq(agents.id, agentTurns.agentId))
    .where(and(eq(agentTurns.workspaceId, workspaceId), eq(agentTurns.eventId, id)))
    .orderBy(asc(agentTurns.createdAt), asc(agentTurns.id))
    .limit(EVENT_TRIGGERED_MAX);
  const turns: EventTriggeredTurn[] = turnRows.map((row) => ({
    id: row.id,
    agentId: row.agentId,
    agentName: row.agentName,
    outcome: traceTurnOutcome({ ...row, retrievedChunks: Number(row.retrievedChunks) }),
    contractName: row.contractName,
    reply: previewReply(row.reply),
  }));
  // A subscribed active agent with no stored turn yet (prototype: "An agent turn is being prepared…").
  let agentPending = false;
  if (turns.length === 0 && event.status === 'accepted') {
    const [subscribed] = await tx
      .select({ agentId: agentSubscriptions.agentId })
      .from(agentSubscriptions)
      .innerJoin(agents, eq(agents.id, agentSubscriptions.agentId))
      .where(
        and(
          eq(agentSubscriptions.workspaceId, workspaceId),
          eq(agentSubscriptions.eventName, event.name),
          eq(agents.status, 'active'),
          isNull(agents.deletedAt),
        ),
      )
      .limit(1);
    agentPending = subscribed !== undefined;
  }
  return { runs: started, turns, skips, agentPending };
}

/** Characters of a reply quoted on the sheet (prototype §4.1). */
const REPLY_PREVIEW_MAX = 120;

function previewReply(reply: string | null): string | null {
  if (reply === null || reply.length === 0) return null;
  return reply.length > REPLY_PREVIEW_MAX ? `${reply.slice(0, REPLY_PREVIEW_MAX)}…` : reply;
}

/** Runs and skips listed per event: far more than one event fans out to in practice. */
const EVENT_TRIGGERED_MAX = 100;

/** The stored event in the SPEC §6.2 shape, parsed, or null. */
export async function findEvent(
  tx: Tx,
  workspaceId: WorkspaceId,
  id: EventId,
): Promise<WeirEvent | null> {
  const [row] = await tx
    .select()
    .from(events)
    .where(and(eq(events.workspaceId, workspaceId), eq(events.id, id)))
    .limit(1);
  if (!row) return null;
  return weirEventSchema.parse({
    id: row.id,
    orgId: row.orgId,
    workspaceId: row.workspaceId,
    ts: row.ts,
    name: row.name,
    data: row.data,
    source: row.source,
    correlationId: row.correlationId,
    causationId: row.causationId,
    hop: row.hop,
    status: row.status,
    reason: row.reason,
    checks: row.checks,
    contractId: row.contractId,
    contractVersion: row.contractVersion,
    idempotencyKey: row.idempotencyKey,
    test: row.test,
    meta: row.meta,
  });
}
