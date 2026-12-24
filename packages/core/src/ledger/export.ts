// Export view as JSON Lines (SPEC FR-94, D-09, D-92). The export covers the entries matching the
// view's search and type that existed when it started (seq up to the head read then), oldest
// first, so the file is a contiguous, offline-checkable slice of the chain when unfiltered. It is
// recorded as `ledger.exported` before any row leaves, with the filter and the row count, never
// row data. Rows stream in batches, each in its own short withTenant() transaction.

import { schema, type WorkspaceId, withTenant } from '@weir/db';
import { append } from '@weir/ledger';
import {
  LEDGER_EXPORT_BATCH_SIZE,
  type LedgerEntry,
  type LedgerView,
  ledgerExportLine,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, gt, lte, max, sql } from 'drizzle-orm';
import { assertLedgerReader, type LedgerReader, ledgerFilter } from './list';

const { ledgerEntries: le } = schema;

export interface LedgerExport {
  /** Entries in the file. */
  count: number;
  /** Highest `seq` the export covers (0 for an empty ledger). */
  upToSeq: number;
  /** The `ledger.exported` entry recording it. */
  recorded: LedgerEntry;
  /** The file, one JSON object per line, each ending in `\n`. */
  lines: () => AsyncGenerator<string>;
}

export interface ExportOptions {
  /** Rows per batch. Defaults to LEDGER_EXPORT_BATCH_SIZE. */
  batchSize?: number;
}

/**
 * Starts an export of `view` (search and type; cursor and open entry are ignored): counts the
 * matching entries up to the current head, records `ledger.exported`, and returns the lines.
 */
export async function exportLedgerView(
  reader: LedgerReader,
  workspaceId: WorkspaceId,
  view: Pick<LedgerView, 'q' | 'type'>,
  options: ExportOptions = {},
): Promise<LedgerExport> {
  assertLedgerReader(reader, workspaceId);
  const batchSize = options.batchSize ?? LEDGER_EXPORT_BATCH_SIZE;
  const where = ledgerFilter(workspaceId, view);
  const { tenant } = reader;

  const { count, upToSeq, recorded } = await span(
    'ledger.export',
    { orgId: tenant.orgId, workspaceId },
    () =>
      withTenant(tenant, async (tx) => {
        const [head] = await tx
          .select({ head: max(le.seq) })
          .from(le)
          .where(eq(le.workspaceId, workspaceId));
        const upTo = Number(head?.head ?? 0);
        const result = await tx.execute<{ n: string }>(
          sql`SELECT count(*)::text AS n FROM ${le} WHERE ${and(where, lte(le.seq, upTo))}`,
        );
        const n = Number(result.rows[0]?.n ?? 0);
        const entry = await append(tx, tenant, {
          workspaceId,
          type: 'ledger.exported',
          actor: tenant.actor,
          subject: { kind: 'ledger', id: workspaceId },
          summary: `Exported ${n} ledger ${n === 1 ? 'entry' : 'entries'}`,
          payload: {
            filter: { q: view.q || null, type: view.type },
            rows: n,
            upToSeq: upTo,
            format: 'jsonl',
          },
        });
        return { count: n, upToSeq: upTo, recorded: entry };
      }),
  );

  async function* lines(): AsyncGenerator<string> {
    let after = 0;
    while (after < upToSeq) {
      const rows = await withTenant(tenant, (tx) =>
        tx
          .select({
            orgId: le.orgId,
            workspaceId: le.workspaceId,
            seq: le.seq,
            ts: sql<string>`to_char(${le.ts} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
            type: le.type,
            actor: le.actor,
            subject: le.subject,
            correlationId: le.correlationId,
            summary: le.summary,
            payloadHash: le.payloadHash,
            prevHash: le.prevHash,
            hash: le.hash,
            redacted: le.redacted,
          })
          .from(le)
          .where(and(where, gt(le.seq, after), lte(le.seq, upToSeq)))
          .orderBy(asc(le.seq))
          .limit(batchSize),
      );
      const last = rows.at(-1);
      if (!last) return;
      let chunk = '';
      for (const row of rows) {
        chunk += `${JSON.stringify(ledgerExportLine({ ...row, payload: {} }))}\n`;
      }
      yield chunk;
      after = last.seq;
    }
  }

  return { count, upToSeq, recorded, lines };
}
