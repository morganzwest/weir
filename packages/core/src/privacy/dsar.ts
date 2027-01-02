// Data subject requests (SPEC FR-95; D-33, D-148; prototype gov-pages.md §1.5): find a subject by
// name, email, phone or reservation reference, export everything held about them as JSON, and
// redact it behind the typed confirmation.
//
// Search looks the key up in `subject_keys` (D-148): keyed digests of the PII fields of every
// event's data and approval's context, written by triggers, probed through a b-tree index (a GIN
// index on the payloads would never be used under forced RLS, as jsonb `@>` is not leakproof).
// A match pulls in its whole correlation (runs, steps, turns, approvals, hand-offs, ledger entries),
// its conversations (messages, hand-offs) and the shadow runs that replayed them. Redaction scrubs
// those rows through dsar_scrub(), deletes the shadow runs (copies of a HubSpot thread, which the
// retention sweep deletes too) and replaces the ledger payloads through ledger_redact(), then
// writes `dsar.redaction` with a digest of the subject key, never the key, in the same
// transaction. Nothing here logs the query or any row.

import { createHash } from 'node:crypto';
import { roleCan } from '@weir/auth/authz';
import { schema, type TenantCtx, type Tx, type WorkspaceId, withTenant } from '@weir/db';
import { append, redact } from '@weir/ledger';
import {
  DSAR_LIMITS,
  type DsarCounts,
  type DsarReason,
  type DsarRedactionCounts,
  type DsarSearchResult,
  dsarCandidates,
  dsarExportSummary,
  dsarQuerySchema,
  dsarReasonLabel,
  dsarRedactInputSchema,
  dsarRedactionSummary,
  dsarScrubKeys,
  dsarSearchKeys,
  Forbidden,
  hubspotThreadOf,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, inArray, or, type SQL, sql } from 'drizzle-orm';

const {
  events,
  runs,
  steps,
  agentTurns,
  conversationHandoffs,
  conversationMessages,
  approvals,
  shadowRuns,
  subjectKeys,
  ledgerEntries: le,
  policies,
  flows,
} = schema;

/** Who asks: their tenant context and the role read from their membership. */
export interface DsarActor {
  tenant: TenantCtx;
  role: string;
}

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

function assertAllowed(
  actor: DsarActor,
  workspaceId: WorkspaceId,
  permission: 'dsar:export' | 'dsar:redact',
) {
  if (!roleCan(actor.role, permission)) throw new Forbidden(FORBIDDEN);
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function parseQuery(q: unknown): string {
  const parsed = dsarQuerySchema.safeParse(q);
  if (!parsed.success) {
    throw new ValidationFailed('The search is not valid.', [
      { path: 'q', message: parsed.error.issues[0]?.message ?? 'Search is not valid' },
    ]);
  }
  return parsed.data;
}

/**
 * The subject digest written to the ledger: sha256 of the organisation and the lower-cased key,
 * so the same request is recognisable in the audit trail without the key itself (FR-95).
 */
export function dsarSubjectDigest(orgId: string, q: string): string {
  return createHash('sha256').update(`${orgId}:${q.trim().toLowerCase()}`).digest('hex');
}

/** Every row found for one subject, by table. */
interface SubjectRows {
  events: { id: string; name: string; ts: string; correlationId: string }[];
  runIds: string[];
  stepIds: string[];
  turnIds: string[];
  messageIds: string[];
  approvalIds: string[];
  handoffIds: string[];
  shadowRunIds: string[];
  ledgerSeqs: number[];
  /** Values to remove from free text: the candidates plus the subject's PII values found. */
  terms: string[];
  scrubKeys: string[];
}

const ids = <T extends { id: string }>(rows: readonly T[]): string[] => rows.map((r) => r.id);
const anyOf = (column: SQL | Parameters<typeof inArray>[0], values: readonly string[]) =>
  values.length === 0 ? sql`false` : inArray(column as never, [...values]);

function collectTerms(
  rows: readonly Record<string, unknown>[],
  keys: readonly string[],
  into: Set<string>,
) {
  for (const row of rows) {
    for (const key of keys) {
      const value = row[key];
      if (typeof value === 'string' && value.trim().length >= DSAR_LIMITS.queryMin) {
        into.add(value.trim());
      }
    }
  }
}

async function findSubject(
  tx: Tx,
  orgId: string,
  workspaceId: WorkspaceId,
  q: string,
): Promise<SubjectRows | null> {
  const [policy] = await tx
    .select({ piiFields: policies.piiFields })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId));
  const piiFields = policy?.piiFields ?? [];
  const keys = dsarSearchKeys(piiFields);

  // The subject index (D-148): b-tree probes on keyed digests, never a payload scan.
  const digests = await tx.execute<{ digests: string[] }>(
    sql`SELECT subject_key_digests(${orgId}, ${q}) AS digests`,
  );
  const matched = await tx
    .select({
      kind: subjectKeys.sourceKind,
      id: subjectKeys.sourceId,
      correlationId: subjectKeys.correlationId,
    })
    .from(subjectKeys)
    .where(
      and(
        eq(subjectKeys.workspaceId, workspaceId),
        anyOf(subjectKeys.keyDigest, digests.rows[0]?.digests ?? []),
      ),
    );
  if (matched.length === 0) return null;
  const correlations = new Set(matched.map((row) => row.correlationId));
  if (correlations.size > DSAR_LIMITS.maxCorrelations) {
    throw new ValidationFailed('The search matches too much data.', [
      {
        path: 'q',
        message: 'This matches too many conversations. Search by email or reservation reference.',
      },
    ]);
  }
  const corr = [...correlations];
  const matchedIds = (kind: 'event' | 'approval') =>
    matched.filter((row) => row.kind === kind).map((row) => row.id);

  // Free text loses every spelling of the key and the subject's other PII values seen next to it.
  const terms = new Set<string>(dsarCandidates(q));
  const matchedEvents = await tx
    .select({ data: events.data })
    .from(events)
    .where(and(eq(events.workspaceId, workspaceId), anyOf(events.id, matchedIds('event'))));
  const matchedApprovals = await tx
    .select({ context: approvals.context })
    .from(approvals)
    .where(
      and(eq(approvals.workspaceId, workspaceId), anyOf(approvals.id, matchedIds('approval'))),
    );
  collectTerms(
    matchedEvents.map((e) => e.data),
    keys,
    terms,
  );
  collectTerms(
    matchedApprovals.map((a) => a.context),
    keys,
    terms,
  );

  const subjectEvents = await tx
    .select({
      id: events.id,
      name: events.name,
      ts: events.ts,
      correlationId: events.correlationId,
      conversationId: sql<string | null>`${events.meta}->>'conversationId'`,
    })
    .from(events)
    .where(and(eq(events.workspaceId, workspaceId), anyOf(events.correlationId, corr)))
    .orderBy(desc(events.ts), desc(events.id));
  const subjectRuns = await tx
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), anyOf(runs.correlationId, corr)));
  const runIds = ids(subjectRuns);
  const subjectSteps = await tx
    .select({ id: steps.id })
    .from(steps)
    .where(and(eq(steps.workspaceId, workspaceId), anyOf(steps.runId, runIds)));
  const subjectTurns = await tx
    .select({ id: agentTurns.id, conversationId: agentTurns.conversationId })
    .from(agentTurns)
    .where(and(eq(agentTurns.workspaceId, workspaceId), anyOf(agentTurns.correlationId, corr)));
  const conversations = new Set<string>();
  for (const row of [...subjectEvents, ...subjectTurns]) {
    if (row.conversationId) conversations.add(row.conversationId);
  }
  const subjectMessages = await tx
    .select({ id: conversationMessages.id })
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.workspaceId, workspaceId),
        or(
          anyOf(conversationMessages.conversationId, [...conversations]),
          anyOf(conversationMessages.runId, runIds),
        ),
      ),
    );
  const subjectApprovals = await tx
    .select({ id: approvals.id })
    .from(approvals)
    .where(
      and(
        eq(approvals.workspaceId, workspaceId),
        or(anyOf(approvals.correlationId, corr), anyOf(approvals.id, matchedIds('approval'))),
      ),
    );
  const approvalIds = ids(subjectApprovals);
  const subjectHandoffs = await tx
    .select({ id: conversationHandoffs.id })
    .from(conversationHandoffs)
    .where(
      and(
        eq(conversationHandoffs.workspaceId, workspaceId),
        or(
          anyOf(conversationHandoffs.conversationId, [...conversations]),
          anyOf(conversationHandoffs.correlationId, corr),
          anyOf(conversationHandoffs.runId, runIds),
        ),
      ),
    );
  // A shadow run replays one HubSpot thread; the thread number is only unique within its portal.
  const threads = [...conversations].flatMap((id) => hubspotThreadOf(id) ?? []);
  const subjectShadowRuns =
    threads.length === 0
      ? []
      : await tx
          .select({ id: shadowRuns.id })
          .from(shadowRuns)
          .where(
            and(
              eq(shadowRuns.workspaceId, workspaceId),
              or(
                ...threads.map((thread) =>
                  and(
                    eq(shadowRuns.portalId, thread.portalId),
                    eq(shadowRuns.threadId, thread.threadId),
                  ),
                ),
              ),
            ),
          );
  const correlatedLedger = await tx
    .select({ seq: le.seq })
    .from(le)
    .where(
      and(eq(le.workspaceId, workspaceId), eq(le.redacted, false), anyOf(le.correlationId, corr)),
    );
  const ledgerSeqs = correlatedLedger.map((r) => Number(r.seq)).sort((a, b) => a - b);

  return {
    events: subjectEvents,
    runIds,
    stepIds: ids(subjectSteps),
    turnIds: ids(subjectTurns),
    messageIds: ids(subjectMessages),
    approvalIds,
    handoffIds: ids(subjectHandoffs),
    shadowRunIds: ids(subjectShadowRuns),
    ledgerSeqs,
    terms: [...terms],
    scrubKeys: dsarScrubKeys(piiFields),
  };
}

const EMPTY_COUNTS: DsarCounts = {
  events: 0,
  runs: 0,
  steps: 0,
  agentTurns: 0,
  messages: 0,
  approvals: 0,
  handoffs: 0,
  shadowRuns: 0,
  ledger: 0,
};

function countsOf(rows: SubjectRows | null): DsarCounts {
  if (!rows) return { ...EMPTY_COUNTS };
  return {
    events: rows.events.length,
    runs: rows.runIds.length,
    steps: rows.stepIds.length,
    agentTurns: rows.turnIds.length,
    messages: rows.messageIds.length,
    approvals: rows.approvalIds.length,
    handoffs: rows.handoffIds.length,
    shadowRuns: rows.shadowRunIds.length,
    ledger: rows.ledgerSeqs.length,
  };
}

/** Finds a subject in `workspaceId` and returns the counts and most recent mentions. */
export async function searchDataSubject(
  actor: DsarActor,
  workspaceId: WorkspaceId,
  query: unknown,
): Promise<DsarSearchResult> {
  assertAllowed(actor, workspaceId, 'dsar:export');
  const q = parseQuery(query);
  return span('dsar.search', { orgId: actor.tenant.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const rows = await findSubject(tx, actor.tenant.orgId, workspaceId, q);
      return {
        counts: countsOf(rows),
        recent: (rows?.events ?? [])
          .slice(0, DSAR_LIMITS.recentMentions)
          .map(({ id, name, ts }) => ({ id, name, ts })),
      };
    }),
  );
}

/** The subject access export (FR-95): everything held about the subject, grouped by table. */
export interface DsarExport {
  subject: string;
  exportedAt: string;
  workspaceId: string;
  counts: DsarCounts;
  events: unknown[];
  runs: unknown[];
  steps: unknown[];
  agentTurns: unknown[];
  messages: unknown[];
  approvals: unknown[];
  handoffs: unknown[];
  shadowRuns: unknown[];
  ledger: unknown[];
}

/** Builds the subject's export and records `dsar.export` (digest and counts only). */
export async function exportDataSubject(
  actor: DsarActor,
  workspaceId: WorkspaceId,
  query: unknown,
): Promise<DsarExport> {
  assertAllowed(actor, workspaceId, 'dsar:export');
  const q = parseQuery(query);
  return span('dsar.export', { orgId: actor.tenant.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const rows = await findSubject(tx, actor.tenant.orgId, workspaceId, q);
      const counts = countsOf(rows);
      const eventIds = rows ? ids(rows.events) : [];
      const exportedEvents = await tx
        .select({
          id: events.id,
          name: events.name,
          ts: events.ts,
          correlationId: events.correlationId,
          status: events.status,
          data: events.data,
        })
        .from(events)
        .where(and(eq(events.workspaceId, workspaceId), anyOf(events.id, eventIds)))
        .orderBy(events.ts, events.id);
      const exportedRuns = await tx
        .select({
          id: runs.id,
          flow: flows.name,
          status: runs.status,
          correlationId: runs.correlationId,
          error: runs.error,
          createdAt: runs.createdAt,
        })
        .from(runs)
        .leftJoin(flows, eq(flows.id, runs.flowId))
        .where(and(eq(runs.workspaceId, workspaceId), anyOf(runs.id, rows?.runIds ?? [])))
        .orderBy(runs.createdAt, runs.id);
      const exportedSteps = await tx
        .select({
          id: steps.id,
          runId: steps.runId,
          name: steps.name,
          type: steps.type,
          status: steps.status,
          input: steps.input,
          output: steps.output,
          error: steps.error,
        })
        .from(steps)
        .where(and(eq(steps.workspaceId, workspaceId), anyOf(steps.id, rows?.stepIds ?? [])))
        .orderBy(steps.runId, steps.createdAt, steps.id);
      const exportedTurns = await tx
        .select({
          id: agentTurns.id,
          agentId: agentTurns.agentId,
          correlationId: agentTurns.correlationId,
          message: agentTurns.message,
          reply: agentTurns.reply,
          reason: agentTurns.reason,
          /** Tool calls and results of a turn that has not decided (ADR 0008). */
          toolProgress: agentTurns.toolProgress,
          createdAt: agentTurns.createdAt,
        })
        .from(agentTurns)
        .where(
          and(eq(agentTurns.workspaceId, workspaceId), anyOf(agentTurns.id, rows?.turnIds ?? [])),
        )
        .orderBy(agentTurns.createdAt, agentTurns.id);
      const exportedMessages = await tx
        .select({
          id: conversationMessages.id,
          conversationId: conversationMessages.conversationId,
          channel: conversationMessages.channel,
          direction: conversationMessages.direction,
          body: conversationMessages.body,
          sentAt: conversationMessages.sentAt,
        })
        .from(conversationMessages)
        .where(
          and(
            eq(conversationMessages.workspaceId, workspaceId),
            anyOf(conversationMessages.id, rows?.messageIds ?? []),
          ),
        )
        .orderBy(conversationMessages.sentAt, conversationMessages.id);
      const exportedApprovals = await tx
        .select({
          id: approvals.id,
          runId: approvals.runId,
          title: approvals.title,
          status: approvals.status,
          context: approvals.context,
          comment: approvals.comment,
          details: approvals.details,
          fields: approvals.fields,
          decidedValues: approvals.values,
          decidedAt: approvals.decidedAt,
        })
        .from(approvals)
        .where(
          and(eq(approvals.workspaceId, workspaceId), anyOf(approvals.id, rows?.approvalIds ?? [])),
        )
        .orderBy(approvals.createdAt, approvals.id);
      const exportedHandoffs = await tx
        .select({
          id: conversationHandoffs.id,
          conversationId: conversationHandoffs.conversationId,
          runId: conversationHandoffs.runId,
          status: conversationHandoffs.status,
          reason: conversationHandoffs.reason,
          summary: conversationHandoffs.summary,
          createdAt: conversationHandoffs.createdAt,
          returnedAt: conversationHandoffs.returnedAt,
        })
        .from(conversationHandoffs)
        .where(
          and(
            eq(conversationHandoffs.workspaceId, workspaceId),
            anyOf(conversationHandoffs.id, rows?.handoffIds ?? []),
          ),
        )
        .orderBy(conversationHandoffs.createdAt, conversationHandoffs.id);
      const exportedShadowRuns = await tx
        .select({
          id: shadowRuns.id,
          agentId: shadowRuns.agentId,
          ticketId: shadowRuns.ticketId,
          threadId: shadowRuns.threadId,
          title: shadowRuns.title,
          guestName: shadowRuns.guestName,
          channel: shadowRuns.channel,
          status: shadowRuns.status,
          thread: shadowRuns.thread,
          results: shadowRuns.results,
          createdAt: shadowRuns.createdAt,
        })
        .from(shadowRuns)
        .where(
          and(
            eq(shadowRuns.workspaceId, workspaceId),
            anyOf(shadowRuns.id, rows?.shadowRunIds ?? []),
          ),
        )
        .orderBy(shadowRuns.createdAt, shadowRuns.id);
      const seqs = rows?.ledgerSeqs ?? [];
      const exportedLedger =
        seqs.length === 0
          ? []
          : await tx
              .select({
                seq: le.seq,
                ts: sql<string>`to_char(${le.ts} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
                type: le.type,
                summary: le.summary,
                payload: le.payload,
              })
              .from(le)
              .where(
                and(
                  eq(le.workspaceId, workspaceId),
                  sql`${le.seq} = ANY (${`{${seqs.join(',')}}`}::bigint[])`,
                ),
              )
              .orderBy(le.seq);
      const recorded = await append(tx, actor.tenant, {
        workspaceId,
        type: 'dsar.export',
        actor: actor.tenant.actor,
        subject: { kind: 'dsar', id: dsarSubjectDigest(actor.tenant.orgId, q) },
        summary: dsarExportSummary(counts),
        payload: { subjectDigest: dsarSubjectDigest(actor.tenant.orgId, q), counts },
      });
      return {
        subject: q,
        exportedAt: recorded.ts,
        workspaceId,
        counts,
        events: exportedEvents,
        runs: exportedRuns,
        steps: exportedSteps,
        agentTurns: exportedTurns,
        messages: exportedMessages,
        approvals: exportedApprovals,
        handoffs: exportedHandoffs,
        shadowRuns: exportedShadowRuns,
        ledger: exportedLedger.map((entry) => ({ ...entry, seq: Number(entry.seq) })),
      };
    }),
  );
}

export interface DsarRedaction {
  counts: DsarRedactionCounts;
  /** `seq` of the `dsar.redaction` entry. */
  seq: number;
  subjectDigest: string;
}

/**
 * Redacts the subject (FR-95) after the typed confirmation: scrubs every row found, replaces the
 * ledger payloads through `ledger_redact()`, deletes the shadow runs and writes
 * `dsar.redaction`, in one transaction.
 */
export async function redactDataSubject(
  actor: DsarActor,
  workspaceId: WorkspaceId,
  input: unknown,
): Promise<DsarRedaction> {
  assertAllowed(actor, workspaceId, 'dsar:redact');
  const parsed = dsarRedactInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationFailed(
      'The redaction is not valid.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  const { q, reason } = parsed.data;
  return span('dsar.redact', { orgId: actor.tenant.orgId, workspaceId }, () =>
    withTenant(actor.tenant, async (tx) => {
      const rows = await findSubject(tx, actor.tenant.orgId, workspaceId, q);
      if (!rows) {
        throw new NotFound('No personal data found for this subject in this workspace.');
      }
      const scrubbed = await scrub(tx, workspaceId, rows);
      const ledger = await redact(tx, actor.tenant, {
        workspaceId,
        seqs: rows.ledgerSeqs,
        reason: dsarReasonLabel(reason as DsarReason),
      });
      const counts: DsarRedactionCounts = { ...scrubbed, ledger };
      const subjectDigest = dsarSubjectDigest(actor.tenant.orgId, q);
      const entry = await append(tx, actor.tenant, {
        workspaceId,
        type: 'dsar.redaction',
        actor: actor.tenant.actor,
        subject: { kind: 'dsar', id: subjectDigest },
        summary: dsarRedactionSummary(reason, counts),
        payload: { subjectDigest, reason, counts },
      });
      return { counts, seq: Number(entry.seq), subjectDigest };
    }),
  );
}

async function scrub(
  tx: Tx,
  workspaceId: WorkspaceId,
  rows: SubjectRows,
): Promise<Omit<DsarRedactionCounts, 'ledger'>> {
  const arr = (values: readonly string[]) => sql`${sql.param([...values])}::text[]`;
  const result = await tx.execute<{
    counts: Omit<DsarRedactionCounts, 'ledger' | 'shadowRuns'>;
  }>(sql`
    SELECT dsar_scrub(${workspaceId}, ${arr(ids(rows.events))}, ${arr(rows.runIds)},
      ${arr(rows.stepIds)}, ${arr(rows.turnIds)}, ${arr(rows.messageIds)},
      ${arr(rows.approvalIds)}, ${arr(rows.scrubKeys)}, ${arr(rows.terms)},
      ${arr(rows.handoffIds)}) AS counts`);
  const counts = result.rows[0]?.counts;
  if (!counts) throw new Error('dsar_scrub returned nothing');
  const deleted = await tx
    .delete(shadowRuns)
    .where(and(eq(shadowRuns.workspaceId, workspaceId), anyOf(shadowRuns.id, rows.shadowRunIds)))
    .returning({ id: shadowRuns.id });
  return { ...counts, shadowRuns: deleted.length };
}
