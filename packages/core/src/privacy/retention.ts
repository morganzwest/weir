// Retention (T6.3, SPEC FR-96, D-34 as amended by D-151; prototype gov-pages §1.6): the Retention
// tab's read and save, and the nightly `retention.sweep`.
//
// The nightly job lists every workspace (retention_workspaces()) and sweeps each in its own job
// (D-156). A workspace on legal hold is skipped; otherwise the sweep scrubs one-day windows from
// its watermarks (`retention_state`) up to the cutoffs, by when rows settled (a run's end, an
// approval's decision, a conversation's last activity; D-156): payloads past
// payload days and transcripts past transcript days through retention_scrub() (the only path that
// changes those rows, as dsar_scrub() for DSAR), the error text of runs and steps past payload days
// (by its own watermark), ledger payloads through ledger_redact() with reason `retention`,
// notifications after 90 days, and past transcript days by when they were created the text of
// hand-offs, agent test runs (D-290; their results go with them) and shadow runs (D-320). Each
// window is one transaction that also moves the watermark, so a crash or a retry resumes where it
// stopped, and the legal hold flag is read again in every window. When anything changed it appends
// one `retention.swept` with counts only (D-95). Nothing here logs row contents.

import { authorize } from '@weir/auth/authz';
import {
  type OrgId,
  type RetentionWorkspace,
  retentionWorkspaces,
  schema,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append, redact } from '@weir/ledger';
import {
  Conflict,
  EMPTY_SWEEP_COUNTS,
  NotFound,
  RETENTION_CONFIRM_WORD,
  RETENTION_COPY,
  type RetentionSettings,
  type RetentionSweepCounts,
  retentionLedgerValues,
  retentionRedactsSooner,
  retentionSchema,
  retentionSweepSummary,
  sameRetention,
  updateRetentionSchema,
  ValidationFailed,
} from '@weir/schemas';
import { getMeter, span } from '@weir/telemetry';
import { and, asc, eq, gt, lt, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';

const {
  agentTestRuns,
  ledgerEntries,
  policies,
  retentionState,
  shadowBatches,
  shadowRuns,
  workspaces,
} = schema;

export const DAY_MS = 86_400_000;
/** D-29: notifications are kept 90 days. */
const NOTIFICATION_RETENTION_DAYS = 90;
/** Ledger entries looked at per transaction. */
const LEDGER_BATCH = 5_000;
/** Who the sweep acts as: the redaction record's `by` and the `retention.swept` actor. */
const SWEEP_ACTOR = Object.freeze({
  kind: 'system',
  id: 'retention.sweep',
  label: 'Retention sweep',
});

// ---------------------------------------------------------------------------------------------
// Retention tab
// ---------------------------------------------------------------------------------------------

/** Who uses the Retention tab: the console request's tenant, role and workspace. */
export interface RetentionActor {
  tenant: TenantCtx;
  workspace: { id: WorkspaceId };
  role: string;
}

export interface RetentionSnapshot extends RetentionSettings {
  /** The policy row's version, sent back with a save (stale forms are refused). */
  updatedAt: string;
}

function workspaceOf(actor: RetentionActor): WorkspaceId {
  authorize(actor, 'retention:write');
  const workspaceId = actor.workspace.id;
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  return workspaceId;
}

async function readSettings(
  tx: Tx,
  workspaceId: WorkspaceId,
  lock: boolean,
): Promise<RetentionSnapshot> {
  const query = tx
    .select({
      retention: policies.retention,
      legalHold: policies.legalHold,
      updatedAt: policies.updatedAt,
    })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId))
    .limit(1);
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw new NotFound('Workspace not found.');
  return {
    retention: retentionSchema.parse(row.retention),
    legalHold: row.legalHold,
    updatedAt: row.updatedAt,
  };
}

/** The workspace's retention settings. Needs `retention:write` (Owner, Admin; SPEC §2.1). */
export async function getRetention(actor: RetentionActor): Promise<RetentionSnapshot> {
  const workspaceId = workspaceOf(actor);
  return withTenant(actor.tenant, (tx) => readSettings(tx, workspaceId, false));
}

/**
 * "Save retention": validates, refuses a stale form (Conflict) and a save that makes the sweep
 * redact sooner (a shorter period, lifting legal hold) without the typed RETENTION_CONFIRM_WORD
 * (D-156), writes the policy row and one `retention.updated` with before and after (prototype
 * payload names). Unchanged values write nothing and return `changed: false`.
 */
export async function updateRetention(
  actor: RetentionActor,
  input: unknown,
): Promise<{ changed: boolean; settings: RetentionSnapshot }> {
  const workspaceId = workspaceOf(actor);
  const parsed = parseInput(updateRetentionSchema, input, RETENTION_COPY.invalidDetail);
  const { tenant } = actor;
  return span('retention.update', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const before = await readSettings(tx, workspaceId, true);
      if (Date.parse(before.updatedAt) !== Date.parse(parsed.expectedUpdatedAt)) {
        throw new Conflict(RETENTION_COPY.changed);
      }
      const after: RetentionSettings = { retention: parsed.retention, legalHold: parsed.legalHold };
      if (sameRetention(before, after)) return { changed: false, settings: before };
      if (
        retentionRedactsSooner(before, after).length > 0 &&
        parsed.confirm !== RETENTION_CONFIRM_WORD
      ) {
        throw new ValidationFailed(RETENTION_COPY.confirmNeeded, [
          { path: 'confirm', message: RETENTION_COPY.confirmNeeded },
        ]);
      }
      await tx
        .update(policies)
        .set({ retention: after.retention, legalHold: after.legalHold })
        .where(eq(policies.workspaceId, workspaceId));
      await append(tx, tenant, {
        workspaceId,
        type: 'retention.updated',
        actor: tenant.actor,
        subject: { kind: 'policy', id: workspaceId },
        summary: RETENTION_COPY.summary,
        payload: { before: retentionLedgerValues(before), after: retentionLedgerValues(after) },
      });
      return { changed: true, settings: await readSettings(tx, workspaceId, false) };
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Nightly sweep
// ---------------------------------------------------------------------------------------------

interface SweepClock {
  now(): Date;
}

export interface WorkspaceSweepResult {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  /** `legal_hold` when the hold stopped the sweep (before or during it). */
  skipped: 'legal_hold' | null;
  counts: RetentionSweepCounts;
  /** Ledger sequence of the `retention.swept` entry; null when nothing changed. */
  entrySeq: number | null;
}

export interface SweepResult {
  workspaces: WorkspaceSweepResult[];
  /** Workspaces whose sweep threw; the others were still swept. */
  failed: { orgId: OrgId; workspaceId: WorkspaceId }[];
}

type ScrubKind = 'payload' | 'transcript' | 'errors' | 'handoffs' | 'notifications';

/** The kinds swept window by window, and the watermark of each. */
const WATERMARKS = {
  payload: 'payloadThrough',
  transcript: 'transcriptThrough',
  errors: 'errorThrough',
} as const;

const tenantOf = (target: RetentionWorkspace): TenantCtx => ({
  orgId: target.orgId,
  workspaceIds: [target.workspaceId],
  actor: SWEEP_ACTOR,
});

const counter = (name: string, description: string) =>
  getMeter('@weir/core').createCounter(name, { description });

function recordRows(kind: ScrubKind | 'ledger', counts: Partial<RetentionSweepCounts>): void {
  const rows = counter('weir_retention_rows_total', 'Rows changed by the retention sweep');
  for (const [table, n] of Object.entries(counts)) {
    if (n && n > 0) rows.add(n, { kind, table });
  }
}

const iso = (d: Date) => d.toISOString();

/** True when the workspace is on legal hold, read in the caller's transaction. */
async function onHold(tx: Tx, workspaceId: WorkspaceId): Promise<boolean> {
  const [row] = await tx
    .select({ legalHold: policies.legalHold })
    .from(policies)
    .where(eq(policies.workspaceId, workspaceId))
    .limit(1);
  return row?.legalHold ?? false;
}

interface StateRow {
  payloadThrough: string | null;
  transcriptThrough: string | null;
  errorThrough: string | null;
  ledgerSeq: number;
}

/** The workspace's watermarks, locked for this transaction; the row is created on first use. */
async function lockState(tx: Tx, target: RetentionWorkspace): Promise<StateRow> {
  await tx
    .insert(retentionState)
    .values({ workspaceId: target.workspaceId, orgId: target.orgId })
    .onConflictDoNothing();
  const [row] = await tx
    .select({
      payloadThrough: retentionState.payloadThrough,
      transcriptThrough: retentionState.transcriptThrough,
      errorThrough: retentionState.errorThrough,
      ledgerSeq: retentionState.ledgerSeq,
    })
    .from(retentionState)
    .where(eq(retentionState.workspaceId, target.workspaceId))
    .for('update');
  if (!row) throw new NotFound('Workspace not found.');
  return row;
}

function addCounts(into: RetentionSweepCounts, add: Partial<RetentionSweepCounts>): void {
  for (const key of Object.keys(into) as (keyof RetentionSweepCounts)[]) {
    into[key] += add[key] ?? 0;
  }
}

async function scrub(
  tx: Tx,
  workspaceId: WorkspaceId,
  kind: ScrubKind,
  from: string,
  to: string,
): Promise<Partial<RetentionSweepCounts>> {
  const result = await tx.execute<{ counts: Partial<RetentionSweepCounts> }>(
    sql`SELECT retention_scrub(${workspaceId}, ${kind}, ${from}::timestamptz, ${to}::timestamptz) AS counts`,
  );
  const counts = result.rows[0]?.counts ?? {};
  recordRows(kind, counts);
  return counts;
}

/**
 * Scrubs `kind` in one-day windows from its watermark up to `cutoff`. The first window starts at
 * -infinity (seeded or imported rows may predate the workspace) and ends a day after the
 * workspace was created. Returns false when legal hold stopped it.
 */
async function sweepWindows(
  target: RetentionWorkspace,
  kind: keyof typeof WATERMARKS,
  cutoff: Date,
  createdAt: Date,
  totals: RetentionSweepCounts,
): Promise<boolean> {
  const column = WATERMARKS[kind];
  for (;;) {
    const step = await withTenant(tenantOf(target), async (tx) => {
      if (await onHold(tx, target.workspaceId)) return 'held' as const;
      const state = await lockState(tx, target);
      const through = state[column];
      const fromMs = through ? Date.parse(through) : Number.NEGATIVE_INFINITY;
      if (fromMs >= cutoff.getTime()) return 'done' as const;
      const toMs = Math.min(
        cutoff.getTime(),
        through ? fromMs + DAY_MS : createdAt.getTime() + DAY_MS,
      );
      const to = new Date(toMs);
      addCounts(totals, await scrub(tx, target.workspaceId, kind, through ?? '-infinity', iso(to)));
      await tx
        .update(retentionState)
        .set({ [column]: iso(to) })
        .where(eq(retentionState.workspaceId, target.workspaceId));
      return 'more' as const;
    });
    if (step === 'held') return false;
    if (step === 'done') return true;
  }
}

/**
 * Redacts ledger payloads older than `cutoff` in batches of LEDGER_BATCH by `seq` (ts never goes
 * backwards within a chain, so the first entry at or after the cutoff ends the scan). Returns
 * false when legal hold stopped it.
 */
async function sweepLedger(
  target: RetentionWorkspace,
  cutoff: Date,
  totals: RetentionSweepCounts,
): Promise<boolean> {
  const ctx = tenantOf(target);
  for (;;) {
    const step = await withTenant(ctx, async (tx) => {
      if (await onHold(tx, target.workspaceId)) return 'held' as const;
      const state = await lockState(tx, target);
      const rows = await tx
        .select({ seq: ledgerEntries.seq, ts: ledgerEntries.ts })
        .from(ledgerEntries)
        .where(
          and(
            eq(ledgerEntries.workspaceId, target.workspaceId),
            gt(ledgerEntries.seq, state.ledgerSeq),
          ),
        )
        .orderBy(asc(ledgerEntries.seq))
        .limit(LEDGER_BATCH);
      const due: number[] = [];
      for (const row of rows) {
        if (Date.parse(row.ts) >= cutoff.getTime()) break;
        due.push(row.seq);
      }
      if (due.length === 0) return 'done' as const;
      const redacted = await redact(tx, ctx, {
        workspaceId: target.workspaceId,
        seqs: due,
        reason: 'retention',
      });
      totals.ledgerPayloads += redacted;
      recordRows('ledger', { ledgerPayloads: redacted });
      await tx
        .update(retentionState)
        .set({ ledgerSeq: due[due.length - 1] })
        .where(eq(retentionState.workspaceId, target.workspaceId));
      return due.length === rows.length && rows.length === LEDGER_BATCH ? 'more' : 'done';
    });
    if (step === 'held') return false;
    if (step === 'done') return true;
  }
}

/** Sweeps one workspace at `now` (D-151, D-156; the `retention.sweep_workspace` job). */
export async function sweepWorkspace(
  target: RetentionWorkspace,
  now: Date,
): Promise<WorkspaceSweepResult> {
  return span(
    'retention.sweep_workspace',
    { orgId: target.orgId, workspaceId: target.workspaceId },
    async () => {
      const ctx = tenantOf(target);
      const counts: RetentionSweepCounts = { ...EMPTY_SWEEP_COUNTS };
      const result = (skipped: 'legal_hold' | null, entrySeq: number | null) => ({
        orgId: target.orgId,
        workspaceId: target.workspaceId,
        skipped,
        counts,
        entrySeq,
      });
      const held = () => {
        counter(
          'weir_retention_workspaces_skipped_total',
          'Workspaces the retention sweep skipped',
        ).add(1, { reason: 'legal_hold' });
        return result('legal_hold', null);
      };

      const start = await withTenant(ctx, async (tx) => {
        const settings = await readSettings(tx, target.workspaceId, false);
        const [ws] = await tx
          .select({ createdAt: workspaces.createdAt })
          .from(workspaces)
          .where(eq(workspaces.id, target.workspaceId))
          .limit(1);
        return { settings, createdAt: new Date(ws?.createdAt ?? now) };
      });
      if (start.settings.legalHold) return held();

      const { payloadDays, transcriptDays } = start.settings.retention;
      const payloadBefore = new Date(now.getTime() - payloadDays * DAY_MS);
      const transcriptBefore = new Date(now.getTime() - transcriptDays * DAY_MS);
      const notificationsBefore = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS);

      if (!(await sweepWindows(target, 'payload', payloadBefore, start.createdAt, counts))) {
        return held();
      }
      if (!(await sweepWindows(target, 'errors', payloadBefore, start.createdAt, counts))) {
        return held();
      }
      if (!(await sweepLedger(target, payloadBefore, counts))) return held();
      if (!(await sweepWindows(target, 'transcript', transcriptBefore, start.createdAt, counts))) {
        return held();
      }

      return withTenant(ctx, async (tx) => {
        if (await onHold(tx, target.workspaceId)) return held();
        addCounts(
          counts,
          await scrub(
            tx,
            target.workspaceId,
            'notifications',
            '-infinity',
            iso(notificationsBefore),
          ),
        );
        // By the hand-off's own age, given back or not: many stay open for good.
        addCounts(
          counts,
          await scrub(tx, target.workspaceId, 'handoffs', '-infinity', iso(transcriptBefore)),
        );
        // D-290: test runs older than the transcript days, with their results (cascade).
        const testRuns = await tx
          .delete(agentTestRuns)
          .where(
            and(
              eq(agentTestRuns.workspaceId, target.workspaceId),
              lt(agentTestRuns.createdAt, iso(transcriptBefore)),
            ),
          )
          .returning({ id: agentTestRuns.id });
        counts.agentTestRuns += testRuns.length;
        recordRows('transcript', { agentTestRuns: testRuns.length });
        // D-320: shadow runs keep a copy of the guest conversation: transcript days too.
        const shadow = await tx
          .delete(shadowRuns)
          .where(
            and(
              eq(shadowRuns.workspaceId, target.workspaceId),
              lt(shadowRuns.createdAt, iso(transcriptBefore)),
            ),
          )
          .returning({ id: shadowRuns.id });
        counts.shadowRuns += shadow.length;
        recordRows('transcript', { shadowRuns: shadow.length });
        // D-323: shadow batches (ticket references and run IDs) go with their runs.
        await tx
          .delete(shadowBatches)
          .where(
            and(
              eq(shadowBatches.workspaceId, target.workspaceId),
              lt(shadowBatches.createdAt, iso(transcriptBefore)),
            ),
          );
        await lockState(tx, target);
        await tx
          .update(retentionState)
          .set({ lastSweptAt: iso(now) })
          .where(eq(retentionState.workspaceId, target.workspaceId));
        const payloadRows = counts.events + counts.runs + counts.steps + counts.approvals;
        const transcriptRows =
          counts.agentTurns +
          counts.messages +
          counts.handoffs +
          counts.agentTestRuns +
          counts.shadowRuns;
        const changed =
          payloadRows +
          transcriptRows +
          counts.errors +
          counts.ledgerPayloads +
          counts.notifications;
        if (changed === 0) return result(null, null);
        const entry = await append(tx, ctx, {
          workspaceId: target.workspaceId,
          type: 'retention.swept',
          actor: SWEEP_ACTOR,
          subject: { kind: 'policy', id: target.workspaceId },
          summary: retentionSweepSummary({
            payloadRows,
            transcriptRows,
            ledgerPayloads: counts.ledgerPayloads,
            errors: counts.errors,
          }),
          payload: {
            payloadBefore: iso(payloadBefore),
            transcriptBefore: iso(transcriptBefore),
            counts: { ...counts },
          },
        });
        return result(null, entry.seq);
      });
    },
  );
}

export interface SweepDeps {
  clock: SweepClock;
  /** Workspace IDs only and counts; never row contents. */
  logger?: {
    info(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
  /** Defaults to every workspace (retention_workspaces()). */
  workspaces?: () => Promise<RetentionWorkspace[]>;
}

/** Every workspace the nightly job sends a per-workspace sweep for (IDs only, D-156). */
export function retentionSweepTargets(): Promise<RetentionWorkspace[]> {
  return retentionWorkspaces();
}

/**
 * Sweeps every workspace one after another at one `now`. A failing
 * workspace is logged and reported in `failed`; the rest are still swept.
 */
export async function sweepRetention(deps: SweepDeps): Promise<SweepResult> {
  const now = deps.clock.now();
  return span('retention.sweep', {}, async () => {
    const targets = await (deps.workspaces ?? retentionWorkspaces)();
    const out: SweepResult = { workspaces: [], failed: [] };
    for (const target of targets) {
      try {
        const swept = await sweepWorkspace(target, now);
        out.workspaces.push(swept);
        if (swept.skipped || swept.entrySeq !== null) {
          deps.logger?.info(
            { workspaceId: target.workspaceId, skipped: swept.skipped, counts: swept.counts },
            'retention sweep',
          );
        }
      } catch (error) {
        out.failed.push({ orgId: target.orgId, workspaceId: target.workspaceId });
        deps.logger?.error(
          {
            workspaceId: target.workspaceId,
            err: error instanceof Error ? { name: error.name } : {},
          },
          'retention sweep failed for a workspace',
        );
      }
    }
    return out;
  });
}
