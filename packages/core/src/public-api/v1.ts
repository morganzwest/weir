// HTTP API v1 reads and actions for API keys (SPEC §8, FR-112, D-39, D-132, D-161). The api has
// already authenticated the key and checked the route's scope; every function here checks the
// scope again (defence in depth) and acts as the key: tenant = the key's workspace only, ledger
// actor = the key (D-86). Actions reuse the console's services through the least role that holds
// the scope's permission, so the rules stay in one place:
//
//   runs:read, ledger:read -> viewer (reads)
//   runs:write             -> builder (runs:operate: cancel, retry)
//   approvals:write        -> approver (approvals:decide, and only approvals whose step asks for
//                             an approver: an admin- or owner-level approval needs a person)
//   flows:read             -> viewer (flows, contracts and agents; D-342)
//   flows:write            -> builder (flows:write: create, save drafts, validate)
//   flows:publish          -> builder (flows:publish)

import {
  type CorrelationId,
  type FlowId,
  type RunId,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type ApiApproval,
  type ApiApprovalPage,
  type ApiEventPage,
  type ApiEventSummary,
  type ApiKeyScope,
  type ApiLedgerPage,
  type ApiRun,
  type ApiRunDetail,
  type ApiRunPage,
  type ApprovalRisk,
  type ApprovalStatus,
  type DecideApprovalInput,
  type EventStatus,
  encodeSeqCursor,
  encodeTimeCursor,
  Forbidden,
  type LedgerEntry,
  type LedgerVerification,
  NotFound,
  type RunStatus,
  type TimeCursor,
  type WeirEvent,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import type { ApiCaller } from '../api-keys/authenticate';
import { apiKeyRequestContext } from '../api-keys/authenticate';
import { type DecideApprovalDeps, type DecidedApproval, decideApproval } from '../approvals/decide';
import { getEventDetail } from '../events/query';
import { verifyLedgerIntegrity } from '../ledger/verify';
import { cancelRun, type RunActionDeps, type RunActionResult, retryRun } from '../runs/actions';
import { getRun } from '../runs/query';

const { approvals, contracts, events, flows, runs } = schema;

/** The least SPEC §2.1 role that holds what each scope allows (D-161). */
const ROLE_FOR_SCOPE: Readonly<
  Record<Exclude<ApiKeyScope, 'events:write' | 'contracts:call'>, string>
> = {
  'runs:read': 'viewer',
  'ledger:read': 'viewer',
  'runs:write': 'builder',
  'approvals:write': 'approver',
  'flows:read': 'viewer',
  'flows:write': 'builder',
  'flows:publish': 'builder',
};

/** How a key acts for one scope: its tenant, workspace and the role the services check. */
export interface ApiKeyActor {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
}

/**
 * The actor for `key` acting under one of `scopes` (the first the key holds). Throws Forbidden
 * with the D-86 copy when it holds none of them.
 */
export function apiKeyActor(
  key: ApiCaller,
  ...scopes: (keyof typeof ROLE_FOR_SCOPE)[]
): ApiKeyActor {
  const scope = scopes.find((candidate) => key.scopes.includes(candidate));
  if (!scope) {
    throw new Forbidden(
      scopes.length === 1
        ? `This ${key.kind === 'cli' ? 'CLI session' : 'API key'} does not have the ${scopes[0]} scope.`
        : `This ${key.kind === 'cli' ? 'CLI session' : 'API key'} needs the ${scopes.slice(0, -1).join(', ')} or ${scopes.at(-1)} scope.`,
    );
  }
  return {
    tenant: apiKeyRequestContext(key).tenant,
    workspace: { id: key.workspaceId },
    // D-346: a CLI session acts with the person's own role (its scopes were already narrowed to
    // what that role can do); a key with the least role that holds the scope.
    role: key.kind === 'cli' ? key.role : ROLE_FOR_SCOPE[scope],
  };
}

const pageOf = <T>(rows: T[], limit: number, cursorOf: (last: T) => string) => {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? cursorOf(last) : null };
};

/** Newest first, strictly after `cursor` in that order. */
const beforeCursor = (
  createdAt: typeof runs.createdAt | typeof approvals.createdAt | typeof events.ts,
  id: typeof runs.id | typeof approvals.id | typeof events.id,
  cursor: TimeCursor,
) =>
  or(
    lt(createdAt, sql`${cursor.t}::timestamptz`),
    and(eq(createdAt, sql`${cursor.t}::timestamptz`), lt(id, cursor.id as never)),
  );

// ---------------------------------------------------------------------------------------------
// Runs

export interface ApiRunListInput {
  status?: RunStatus | undefined;
  flowId?: string | undefined;
  test: boolean;
  cursor: TimeCursor | null;
  limit: number;
}

/** `GET /v1/runs`: the workspace's runs, newest first, with cursor pagination. */
export async function listRunsForKey(key: ApiCaller, input: ApiRunListInput): Promise<ApiRunPage> {
  const actor = apiKeyActor(key, 'runs:read');
  const workspaceId = key.workspaceId;
  return span('api.runs.list', { orgId: key.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const rows = await tx
        .select({
          id: runs.id,
          flowId: runs.flowId,
          flowName: flows.name,
          flowVersion: runs.flowVersion,
          status: runs.status,
          test: runs.test,
          eventId: runs.eventId,
          eventName: events.name,
          correlationId: runs.correlationId,
          error: runs.error,
          createdAt: runs.createdAt,
          startedAt: runs.startedAt,
          endedAt: runs.endedAt,
          tokens: runs.tokens,
          costMicroPence: runs.costMicroPence,
        })
        .from(runs)
        .innerJoin(flows, eq(flows.id, runs.flowId))
        .innerJoin(events, eq(events.id, runs.eventId))
        .where(
          and(
            eq(runs.workspaceId, workspaceId),
            eq(runs.test, input.test),
            input.status ? eq(runs.status, input.status) : undefined,
            input.flowId ? eq(runs.flowId, input.flowId as FlowId) : undefined,
            input.cursor ? beforeCursor(runs.createdAt, runs.id, input.cursor) : undefined,
          ),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(input.limit + 1);
      const page = pageOf(rows, input.limit, (last) =>
        encodeTimeCursor({ t: last.createdAt, id: last.id }),
      );
      return { ...page, items: page.items.map((row) => row as ApiRun) };
    }),
  );
}

/** `GET /v1/runs/{id}`: the run with its steps, inputs, outputs and logs. */
export async function getRunForKey(key: ApiCaller, id: string): Promise<ApiRunDetail> {
  const run = await getRun(apiKeyActor(key, 'runs:read'), id);
  return {
    id: run.id,
    flowId: run.flowId,
    flowName: run.flowName,
    flowVersion: run.flowVersion,
    status: run.status,
    test: run.test,
    eventId: run.eventId,
    eventName: run.eventName,
    correlationId: run.correlationId,
    error: run.error,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    tokens: run.tokens,
    costMicroPence: run.costMicroPence,
    steps: run.steps.map((step) => ({
      id: step.id,
      nodeId: step.nodeId,
      name: step.name,
      type: step.type,
      status: step.status,
      attempt: step.attempt,
      startedAt: step.startedAt,
      endedAt: step.endedAt,
      input: step.input,
      output: step.output,
      error: step.error,
      logs: step.logs,
    })),
  } as ApiRunDetail;
}

/** `POST /v1/runs/{id}/cancel` (FR-75, `runs:write`, D-39). */
export async function cancelRunForKey(
  key: ApiCaller,
  id: string,
  deps: RunActionDeps = {},
): Promise<RunActionResult> {
  return cancelRun(apiKeyActor(key, 'runs:write'), key.workspaceId, id, deps);
}

/** `POST /v1/runs/{id}/retry`: resume from the failed step (FR-75, `runs:write`, D-39). */
export async function retryRunForKey(
  key: ApiCaller,
  id: string,
  deps: RunActionDeps = {},
): Promise<RunActionResult> {
  return retryRun(apiKeyActor(key, 'runs:write'), key.workspaceId, id, deps);
}

// ---------------------------------------------------------------------------------------------
// Approvals

const approvalColumns = {
  id: approvals.id,
  runId: approvals.runId,
  flowId: approvals.flowId,
  stepName: approvals.stepName,
  title: approvals.title,
  status: approvals.status,
  risk: approvals.risk,
  role: approvals.role,
  sla: approvals.sla,
  slaDueAt: approvals.slaDueAt,
  slaBreachedAt: approvals.slaBreachedAt,
  createdAt: approvals.createdAt,
  decidedAt: approvals.decidedAt,
};

const toApiApproval = (
  row: Omit<ApiApproval, 'status' | 'risk'> & { status: string; risk: string },
): ApiApproval => ({
  ...row,
  status: row.status as ApprovalStatus,
  risk: row.risk as ApprovalRisk,
});

export interface ApiApprovalListInput {
  status?: ApprovalStatus | undefined;
  cursor: TimeCursor | null;
  limit: number;
}

/**
 * `GET /v1/approvals` (`runs:read` or `approvals:write`, as the live stream, D-90): newest first.
 * The context, recommendation reason and comment stay in the console (they may hold personal data).
 */
export async function listApprovalsForKey(
  key: ApiCaller,
  input: ApiApprovalListInput,
): Promise<ApiApprovalPage> {
  const actor = apiKeyActor(key, 'runs:read', 'approvals:write');
  const workspaceId = key.workspaceId;
  return span('api.approvals.list', { orgId: key.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const rows = await tx
        .select(approvalColumns)
        .from(approvals)
        .where(
          and(
            eq(approvals.workspaceId, workspaceId),
            input.status ? eq(approvals.status, input.status) : undefined,
            input.cursor
              ? beforeCursor(approvals.createdAt, approvals.id, input.cursor)
              : undefined,
          ),
        )
        .orderBy(desc(approvals.createdAt), desc(approvals.id))
        .limit(input.limit + 1);
      const page = pageOf(rows, input.limit, (last) =>
        encodeTimeCursor({ t: last.createdAt, id: last.id }),
      );
      return { ...page, items: page.items.map(toApiApproval) };
    }),
  );
}

/** `GET /v1/approvals/{id}` (`runs:read` or `approvals:write`, D-342): one approval. */
export async function getApprovalForKey(key: ApiCaller, id: string): Promise<ApiApproval> {
  const actor = apiKeyActor(key, 'runs:read', 'approvals:write');
  const workspaceId = key.workspaceId;
  return span('api.approvals.get', { orgId: key.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const [row] = await tx
        .select(approvalColumns)
        .from(approvals)
        .where(and(eq(approvals.workspaceId, workspaceId), eq(approvals.id, id as never)))
        .limit(1);
      if (!row) throw new NotFound('Approval not found in this workspace.');
      return toApiApproval(row);
    }),
  );
}

/**
 * `POST /v1/approvals/{id}` (FR-82, `approvals:write`): decides as the key, which may decide only
 * approvals whose step asks for an approver (D-132). `decided_by` stays null; the ledger actor is
 * the key.
 */
export async function decideApprovalForKey(
  key: ApiCaller,
  id: string,
  input: DecideApprovalInput,
  deps: DecideApprovalDeps = {},
): Promise<DecidedApproval> {
  return decideApproval(apiKeyActor(key, 'approvals:write'), key.workspaceId, id, input, deps);
}

// ---------------------------------------------------------------------------------------------
// Ledger

export interface ApiLedgerListInput {
  correlationId?: string | undefined;
  type?: string | undefined;
  /** Entries after this seq. */
  afterSeq: number | null;
  limit: number;
}

interface LedgerRow {
  [column: string]: unknown;
  org_id: string;
  workspace_id: string;
  seq: string;
  ts: string;
  type: string;
  actor: LedgerEntry['actor'];
  subject: LedgerEntry['subject'];
  correlation_id: string | null;
  summary: string;
  payload: Record<string, unknown>;
  payload_hash: string;
  prev_hash: string;
  hash: string;
  redacted: boolean;
}

/** `GET /v1/ledger`: entries with their hashes, by `seq` ascending (FR-90, `ledger:read`). */
export async function listLedgerForKey(
  key: ApiCaller,
  input: ApiLedgerListInput,
): Promise<ApiLedgerPage> {
  const actor = apiKeyActor(key, 'ledger:read');
  const workspaceId = key.workspaceId;
  return span('api.ledger.list', { orgId: key.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const filters = [sql`e.workspace_id = ${workspaceId}`];
      if (input.correlationId) {
        filters.push(sql`e.correlation_id = ${input.correlationId as CorrelationId}`);
      }
      if (input.type) filters.push(sql`e.type = ${input.type}`);
      if (input.afterSeq !== null) filters.push(sql`e.seq > ${input.afterSeq}`);
      const result = await tx.execute<LedgerRow>(sql`
        select e.org_id, e.workspace_id, e.seq::text as seq,
          to_char(e.ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as ts,
          e.type, e.actor, e.subject, e.correlation_id, e.summary, e.payload, e.payload_hash,
          e.prev_hash, e.hash, e.redacted
        from ledger_entries e
        where ${sql.join(filters, sql` and `)}
        order by e.seq asc
        limit ${input.limit + 1}`);
      const entries = result.rows.map(
        (row): LedgerEntry => ({
          orgId: row.org_id,
          workspaceId: row.workspace_id,
          seq: Number(row.seq),
          ts: row.ts,
          type: row.type,
          actor: row.actor,
          subject: row.subject,
          correlationId: row.correlation_id,
          summary: row.summary,
          payload: row.payload,
          payloadHash: row.payload_hash,
          prevHash: row.prev_hash,
          hash: row.hash,
          redacted: row.redacted,
        }),
      );
      return pageOf(entries, input.limit, (last) => encodeSeqCursor(last.seq));
    }),
  );
}

/** `POST /v1/ledger/verify` (FR-92): verifies the chain and records `ledger.verified` as the key. */
export async function verifyLedgerForKey(
  key: ApiCaller,
): Promise<LedgerVerification & { recordedSeq: number | null }> {
  const { recorded, ...verification } = await verifyLedgerIntegrity(
    apiKeyActor(key, 'ledger:read'),
    key.workspaceId,
  );
  return { ...verification, recordedSeq: recorded?.seq ?? null };
}

// ---------------------------------------------------------------------------------------------
// Events and contracts

/** `GET /v1/events/{id}` (`runs:read`): the stored event and the runs it started. */
export async function getEventForKey(
  key: ApiCaller,
  id: string,
): Promise<{ event: WeirEvent; runs: { id: RunId }[] }> {
  const detail = await getEventDetail(apiKeyActor(key, 'runs:read'), id);
  return {
    event: detail.event,
    runs: detail.triggered.runs.map((run) => ({ id: run.id as RunId })),
  };
}

export interface ApiEventListInput {
  name?: string | undefined;
  status?: EventStatus | undefined;
  correlationId?: string | undefined;
  test: boolean;
  cursor: TimeCursor | null;
  limit: number;
}

/**
 * `GET /v1/events` (`runs:read`, D-342): accepted and blocked events, newest first. Rows leave out
 * the data and meta (they may hold personal data); `GET /v1/events/{id}` returns them.
 */
export async function listEventsForKey(
  key: ApiCaller,
  input: ApiEventListInput,
): Promise<ApiEventPage> {
  const actor = apiKeyActor(key, 'runs:read');
  const workspaceId = key.workspaceId;
  return span('api.events.list', { orgId: key.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const rows = await tx
        .select({
          id: events.id,
          orgId: events.orgId,
          workspaceId: events.workspaceId,
          ts: events.ts,
          name: events.name,
          source: events.source,
          correlationId: events.correlationId,
          causationId: events.causationId,
          hop: events.hop,
          status: events.status,
          reason: events.reason,
          checks: events.checks,
          contractId: events.contractId,
          contractVersion: events.contractVersion,
          idempotencyKey: events.idempotencyKey,
          test: events.test,
        })
        .from(events)
        .where(
          and(
            eq(events.workspaceId, workspaceId),
            eq(events.test, input.test),
            input.name ? eq(events.name, input.name) : undefined,
            input.status ? eq(events.status, input.status) : undefined,
            input.correlationId
              ? eq(events.correlationId, input.correlationId as CorrelationId)
              : undefined,
            input.cursor ? beforeCursor(events.ts, events.id, input.cursor) : undefined,
          ),
        )
        .orderBy(desc(events.ts), desc(events.id))
        .limit(input.limit + 1);
      const page = pageOf(rows, input.limit, (last) =>
        encodeTimeCursor({ t: last.ts, id: last.id }),
      );
      return { ...page, items: page.items.map((row) => row as unknown as ApiEventSummary) };
    }),
  );
}

/**
 * Whether the key's workspace has a contract called `name`, active or deprecated (`POST
 * /v1/contracts/{name}` answers 404 otherwise; the gateway refuses deprecated ones, FR-22 #3).
 */
export async function contractExistsForKey(key: ApiCaller, name: string): Promise<boolean> {
  if (!key.scopes.includes('contracts:call')) {
    throw new Forbidden('This API key does not have the contracts:call scope.');
  }
  const { tenant } = apiKeyRequestContext(key);
  return withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({ id: contracts.id })
      .from(contracts)
      .where(and(eq(contracts.workspaceId, key.workspaceId), eq(contracts.name, name)))
      .limit(1);
    return row !== undefined;
  });
}
