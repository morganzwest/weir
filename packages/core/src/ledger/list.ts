// The Audit ledger's Entries list and entry sheet (SPEC FR-90, FR-93, prototype gov-pages.md §1.1,
// §1.2, D-92). Every SPEC §2.1 role reads the ledger. Lists are keyset-paginated on the gapless
// `seq` (newest first), so a page never shifts while entries are appended, and never use OFFSET.

import { roleCan } from '@weir/auth/authz';
import { schema, type TenantCtx, type WorkspaceId, withTenant } from '@weir/db';
import { inspectEntry } from '@weir/ledger';
import {
  Forbidden,
  LEDGER_COUNT_CAP,
  LEDGER_PAGE_SIZE,
  type LedgerBreakReason,
  type LedgerEntry,
  type LedgerListItem,
  type LedgerPage,
  type LedgerView,
  ledgerGroupTypes,
  ledgerLikePattern,
  ledgerSearchSeq,
  NotFound,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, desc, eq, gt, ilike, inArray, lt, or, type SQL, sql } from 'drizzle-orm';

const { ledgerEntries: le } = schema;

/** Who reads the ledger: their tenant context and the role read from their membership. */
export interface LedgerReader {
  tenant: TenantCtx;
  role: string;
}

/** Same wording as the console's other refusals (CONVENTIONS §5); names no role or person. */
const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

/** Refuses a reader without `ledger:read` or outside the workspace. */
export function assertLedgerReader(reader: LedgerReader, workspaceId: WorkspaceId): void {
  if (!roleCan(reader.role, 'ledger:read')) throw new Forbidden(FORBIDDEN);
  if (!reader.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

/** The search and type filter of a view as a WHERE clause (always scoped to the workspace). */
export function ledgerFilter(workspaceId: WorkspaceId, view: Pick<LedgerView, 'q' | 'type'>): SQL {
  const parts: (SQL | undefined)[] = [eq(le.workspaceId, workspaceId)];
  if (view.type) parts.push(inArray(le.type, [...ledgerGroupTypes(view.type)]));
  if (view.q) {
    const pattern = ledgerLikePattern(view.q);
    const seq = ledgerSearchSeq(view.q);
    parts.push(
      or(
        ilike(le.summary, pattern),
        ilike(le.correlationId, pattern),
        sql`${le.subject}->>'id' ILIKE ${pattern}`,
        ilike(le.hash, pattern),
        sql`${le.actor}->>'label' ILIKE ${pattern}`,
        seq === null ? undefined : eq(le.seq, seq),
      ),
    );
  }
  return and(...parts) as SQL;
}

const listColumns = {
  seq: le.seq,
  ts: sql<string>`to_char(${le.ts} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  type: le.type,
  actor: le.actor,
  subject: le.subject,
  correlationId: le.correlationId,
  summary: le.summary,
  hash: le.hash,
  redacted: le.redacted,
};

/**
 * One page of the Entries table for `view` (FR-90, prototype §1.1): 50 entries, newest first.
 * `before` pages to older entries, `after` to newer ones; an `after` page that reaches the newest
 * entry becomes the newest page (cursor null), so live updates resume there.
 */
export async function listLedgerEntries(
  reader: LedgerReader,
  workspaceId: WorkspaceId,
  view: LedgerView,
): Promise<LedgerPage> {
  assertLedgerReader(reader, workspaceId);
  const filtered = view.q !== '' || view.type !== null;

  return span('ledger.list', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const where = ledgerFilter(workspaceId, view);
      const select = () => tx.select(listColumns).from(le);

      const before = view.before;
      let after = view.after;
      let rows: LedgerListItem[];
      let hasNewer = false;
      let olderBeyond: boolean | null = null;
      if (after !== null) {
        const newer = await select()
          .where(and(where, gt(le.seq, after)))
          .orderBy(asc(le.seq))
          .limit(LEDGER_PAGE_SIZE + 1);
        if (newer.length > LEDGER_PAGE_SIZE) {
          rows = newer.slice(0, LEDGER_PAGE_SIZE).reverse();
          hasNewer = true;
        } else {
          after = null;
          rows = [];
        }
      } else {
        rows = [];
      }
      if (after === null) {
        const older = await select()
          .where(before === null ? where : and(where, lt(le.seq, before)))
          .orderBy(desc(le.seq))
          .limit(LEDGER_PAGE_SIZE + 1);
        olderBeyond = older.length > LEDGER_PAGE_SIZE;
        rows = older.slice(0, LEDGER_PAGE_SIZE);
      }

      // Counts: unfiltered views use the gapless seq (exact and cheap); filtered views count
      // matches up to the cap.
      const top = rows[0]?.seq ?? null;
      let total: number;
      let newerCount: number;
      let capped = false;
      if (!filtered) {
        const [head] = await tx
          .select({ head: sql<string>`coalesce(max(${le.seq}), 0)::text` })
          .from(le)
          .where(eq(le.workspaceId, workspaceId));
        total = Number(head?.head ?? 0);
        newerCount =
          top === null ? (before === null ? 0 : Math.max(0, total - before + 1)) : total - top;
      } else {
        const count = async (extra?: SQL) => {
          const result = await tx.execute<{ n: number }>(sql`
            SELECT count(*)::int AS n FROM (
              SELECT 1 FROM ${le} WHERE ${extra ? and(where, extra) : where} LIMIT ${LEDGER_COUNT_CAP + 1}
            ) AS matches`);
          return Number(result.rows[0]?.n ?? 0);
        };
        total = await count();
        newerCount =
          top !== null
            ? await count(gt(le.seq, top))
            : before === null
              ? 0
              : await count(sql`${le.seq} >= ${before}`);
        capped = total > LEDGER_COUNT_CAP || newerCount > LEDGER_COUNT_CAP;
      }

      if (after === null && before !== null) hasNewer = newerCount > 0;
      const hasOlder =
        olderBeyond ?? (rows.length > 0 && (capped || total - newerCount - rows.length > 0));
      const pages = Math.max(1, Math.ceil(total / LEDGER_PAGE_SIZE));
      return {
        entries: rows,
        total,
        capped,
        page: capped ? null : Math.min(pages, Math.floor(newerCount / LEDGER_PAGE_SIZE) + 1),
        pages: capped ? null : pages,
        hasNewer,
        hasOlder,
        before: after === null ? before : null,
        after,
      };
    }),
  );
}

export interface LedgerEntryDetail {
  entry: LedgerEntry;
  /** Per-entry verification (FR-93). */
  check: { ok: boolean; reasons: LedgerBreakReason[] };
}

/** Entry `seq` with its per-entry verification, or NotFound. */
export async function getLedgerEntry(
  reader: LedgerReader,
  workspaceId: WorkspaceId,
  seq: number,
): Promise<LedgerEntryDetail> {
  assertLedgerReader(reader, workspaceId);
  const inspected = await span('ledger.entry', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, (tx) => inspectEntry(tx, workspaceId, seq)),
  );
  if (!inspected) throw new NotFound('Ledger entry not found.');
  return { entry: inspected.entry, check: { ok: inspected.ok, reasons: inspected.reasons } };
}
