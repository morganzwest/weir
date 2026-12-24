// ledger.append(): the only way application code writes the ledger (CLAUDE.md golden rule 3,
// SPEC FR-90, §6.5, BUILD_PLAN §3.2). Runs inside the caller's transaction, so the entry commits
// or rolls back with the state change it records.

import { type CorrelationId, isId, type TenantCtx, type Tx, type WorkspaceId } from '@weir/db';
import {
  type FieldIssue,
  isLedgerEntryType,
  type LedgerActor,
  type LedgerEntry,
  type LedgerEntryType,
  type LedgerSubject,
  ledgerActorSchema,
  ledgerSubjectSchema,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { ENTRY_COLUMNS, type EntryRow, toEntry } from './entry';
import { sha256Hex } from './hash';
import { CanonicalizeError, canonicalize } from './jcs';

/** What a caller records. `seq`, `ts`, `prev_hash` and `hash` are assigned by the database. */
export interface LedgerInput {
  workspaceId: WorkspaceId;
  type: LedgerEntryType;
  actor: LedgerActor;
  subject: LedgerSubject;
  correlationId?: CorrelationId | null;
  /**
   * One line for the ledger list. Never put personal data here: redaction (FR-95) replaces the
   * payload but keeps the summary, which is not covered by the hash.
   */
  summary: string;
  /** JSON object (I-JSON, no NUL characters). Defaults to `{}`. Personal data belongs here. */
  payload?: Record<string, unknown>;
}

/** A validated input plus its canonical payload, ready for ledger_append(). */
export interface ParsedLedgerInput {
  workspaceId: WorkspaceId;
  type: LedgerEntryType;
  actor: LedgerActor;
  subject: LedgerSubject;
  correlationId: CorrelationId | null;
  summary: string;
  payload: Record<string, unknown>;
  /** RFC 8785 JCS text of `payload`. Stored as the jsonb payload and hashed as payload_hash. */
  canonicalPayload: string;
}

const inputSchema = z.object({
  workspaceId: z.string().refine((v) => isId('ws', v), 'Expected a workspace ID'),
  type: z.string().refine(isLedgerEntryType, 'Unknown ledger entry type'),
  actor: ledgerActorSchema,
  subject: ledgerSubjectSchema,
  correlationId: z
    .string()
    .refine((v) => isId('cor', v), 'Expected a correlation ID')
    .nullish(),
  summary: z.string().trim().min(1, 'Summary is required').max(1000, 'Summary is too long'),
  payload: z.record(z.string(), z.unknown(), 'Payload must be a JSON object').optional(),
});

function payloadPath(jcsPath: string): string {
  return jcsPath.replace(/^\$/, 'payload');
}

/** Postgres jsonb cannot store U+0000 in strings or keys; find the first one, by path. */
function findNul(value: unknown, path: string): string | null {
  if (typeof value === 'string') {
    return value.includes('\u0000') ? path : null;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findNul(item, `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      const childPath = /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[…]`;
      if (key.includes('\u0000')) return childPath;
      const found = findNul(item, childPath);
      if (found) return found;
    }
  }
  return null;
}

function invalid(issues: FieldIssue[]): ValidationFailed {
  return new ValidationFailed('The ledger entry is not valid.', issues);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when `summary` contains the label of a human actor as a whole word (D-76, D-95: the summary is
 * neither hashed nor redacted, so it must not name a person; names belong in actor and payload).
 * Labels shorter than two characters are ignored so "a person" never matches a label "A".
 */
export function summaryNamesPerson(
  summary: string,
  actor: { readonly kind: string; readonly label: string },
): boolean {
  if (actor.kind !== 'human') return false;
  const label = actor.label.trim();
  if (label.length < 2) return false;
  const word = '[\\p{L}\\p{N}]';
  return new RegExp(`(?<!${word})${escapeRegExp(label)}(?!${word})`, 'u').test(summary);
}

const PERSON_IN_SUMMARY: FieldIssue = {
  path: 'summary',
  message: 'Summary must not name a person; keep names in the actor and payload',
};

/** Validates and canonicalises an input. Throws ValidationFailed naming paths, never values. */
export function parseLedgerInput(input: unknown): ParsedLedgerInput {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    throw invalid(
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  const data = parsed.data;
  const payload = data.payload ?? {};
  let canonicalPayload: string;
  try {
    canonicalPayload = canonicalize(payload);
  } catch (error) {
    if (error instanceof CanonicalizeError) {
      throw invalid([{ path: payloadPath(error.path), message: 'Value is not valid JSON' }]);
    }
    throw error;
  }
  if (summaryNamesPerson(data.summary, data.actor)) {
    throw invalid([PERSON_IN_SUMMARY]);
  }
  const nulPath = findNul(payload, 'payload');
  if (nulPath) {
    throw invalid([{ path: nulPath, message: 'Text must not contain NUL characters' }]);
  }
  return {
    workspaceId: data.workspaceId as WorkspaceId,
    type: data.type as LedgerEntryType,
    actor: data.actor,
    subject: data.subject,
    correlationId: (data.correlationId ?? null) as CorrelationId | null,
    summary: data.summary,
    payload,
    canonicalPayload,
  };
}

/**
 * Appends one entry to the workspace chain through ledger_append() and returns the stored row.
 * Computes `payload_hash = sha256_hex(JCS(payload))` here (SPEC §6.5); the database assigns the
 * gapless `seq`, `ts`, `prev_hash` and `hash` under a per-workspace lock held until `tx` ends, so
 * keep transactions that append short. `tx` must be a withTenant() transaction for `ctx` at the
 * default READ COMMITTED isolation.
 */
export async function append(tx: Tx, ctx: TenantCtx, input: LedgerInput): Promise<LedgerEntry> {
  const entry = parseLedgerInput(input);
  if (summaryNamesPerson(entry.summary, ctx.actor)) {
    throw invalid([PERSON_IN_SUMMARY]);
  }
  if (!ctx.workspaceIds.includes(entry.workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
  const hash = sha256Hex(entry.canonicalPayload);
  return span(
    'ledger.append',
    {
      orgId: ctx.orgId,
      workspaceId: entry.workspaceId,
      correlationId: entry.correlationId ?? undefined,
      'weir.ledger.type': entry.type,
    },
    async (s) => {
      const result = await tx.execute<EntryRow>(sql`
        SELECT ${ENTRY_COLUMNS}
          FROM ledger_append(${ctx.orgId}, ${entry.workspaceId}, ${entry.type},
            ${JSON.stringify(entry.actor)}::jsonb, ${JSON.stringify(entry.subject)}::jsonb,
            ${entry.correlationId}, ${entry.summary}, ${entry.canonicalPayload}::jsonb, ${hash}) AS e`);
      const row = result.rows[0];
      if (!row) {
        throw new Error('ledger_append() returned no row.');
      }
      const stored = toEntry(row);
      s.setAttribute('weir.ledger.seq', stored.seq);
      return stored;
    },
  );
}
