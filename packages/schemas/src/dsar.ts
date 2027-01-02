// Data subject requests (SPEC FR-95, D-33, D-148; prototype gov-pages.md §1.5). Pure rules shared
// by the DSAR service and the console: the query, the exact-key candidates searched over the GIN
// indexes, the scrub key set, the reasons and the typed confirmation, and the result shapes.

import { z } from 'zod';

export const DSAR_LIMITS = {
  queryMin: 3,
  queryMax: 200,
  /** Correlations one subject may span before the search asks for a narrower key. */
  maxCorrelations: 500,
  /** Most recent mentions listed under the stat tiles. */
  recentMentions: 6,
} as const;

/** The typed confirmation of Redact personal data (FR-95). Exact and case-sensitive. */
export const DSAR_CONFIRM_WORD = 'REDACT';

/** Reasons offered by the redaction dialog; the value is what `ledger_redact()` records. */
export const DSAR_REASONS = [
  { value: 'erasure_request', label: 'Erasure request (GDPR Art. 17)' },
  { value: 'retention_expired', label: 'Retention period expired' },
  { value: 'entered_in_error', label: 'Data entered in error' },
] as const;
export type DsarReason = (typeof DSAR_REASONS)[number]['value'];
const REASON_VALUES = DSAR_REASONS.map((reason) => reason.value) as [DsarReason, ...DsarReason[]];

export const dsarReasonLabel = (reason: DsarReason): string =>
  DSAR_REASONS.find((r) => r.value === reason)?.label ?? reason;

/** What replaces a scrubbed value, everywhere. */
export const REDACTED_TEXT = '[redacted]';

export const dsarQuerySchema = z
  .string()
  .trim()
  .min(DSAR_LIMITS.queryMin, `Type at least ${DSAR_LIMITS.queryMin} characters`)
  .max(DSAR_LIMITS.queryMax, `Use at most ${DSAR_LIMITS.queryMax} characters`);

export const dsarSearchInputSchema = z.strictObject({ q: dsarQuerySchema });
export type DsarSearchInput = z.infer<typeof dsarSearchInputSchema>;

export const dsarRedactInputSchema = z.strictObject({
  q: dsarQuerySchema,
  reason: z.enum(REASON_VALUES),
  confirm: z
    .string()
    .refine((v) => v === DSAR_CONFIRM_WORD, `Type ${DSAR_CONFIRM_WORD} to confirm`),
});
export type DsarRedactInput = z.infer<typeof dsarRedactInputSchema>;

/** Subject keys indexed at the top level of event data and approval context (D-33). */
export const DSAR_EXTRA_SEARCH_KEYS = ['reservationId'] as const;

/**
 * Keys scrubbed at any depth, in addition to the workspace's `policy.pii_fields` (D-33, D-132
 * follow-up `comment`, D-148 `reservationId`).
 */
export const DSAR_EXTRA_SCRUB_KEYS = [
  'reservationId',
  'message',
  'description',
  'reason',
  'reply',
  'text',
  'comment',
  // A hand-off's summary, as its event and its step keep it.
  'summary',
] as const;

const PHONE_SHAPE = /^\+?[\d\s().-]{7,}$/;

function titleCase(value: string): string {
  return value.toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (_, sep: string, ch: string) => {
    return sep + ch.toUpperCase();
  });
}

/**
 * The spellings of a subject key removed from free text on redaction: as typed, lower-cased,
 * upper-cased, title-cased and, for a phone number, its digits with and without a leading `+`.
 * (Search itself is case-insensitive through `subject_key_digests()`.)
 */
export function dsarCandidates(query: string): string[] {
  const q = query.trim();
  const out = new Set<string>([q, q.toLowerCase(), q.toUpperCase(), titleCase(q)]);
  if (PHONE_SHAPE.test(q)) {
    const digits = q.replace(/\D/g, '');
    if (digits.length >= 7) {
      out.add(digits);
      out.add(`+${digits}`);
    }
  }
  return [...out].filter((v) => v.length >= DSAR_LIMITS.queryMin);
}

/** Keys searched at the top level: the policy's PII fields plus the reservation reference. */
export function dsarSearchKeys(piiFields: readonly string[]): string[] {
  return [...new Set([...piiFields, ...DSAR_EXTRA_SEARCH_KEYS])];
}

/** Keys scrubbed at any depth: the policy's PII fields plus the free-text keys. */
export function dsarScrubKeys(piiFields: readonly string[]): string[] {
  return [...new Set([...piiFields, ...DSAR_EXTRA_SCRUB_KEYS])];
}

/** Rows found for one subject, by table. */
export interface DsarCounts {
  events: number;
  runs: number;
  steps: number;
  agentTurns: number;
  messages: number;
  approvals: number;
  handoffs: number;
  /** Replays of the subject's HubSpot conversations (D-320); a redaction deletes them. */
  shadowRuns: number;
  ledger: number;
}

export interface DsarMention {
  id: string;
  name: string;
  ts: string;
}

/** What the Data subject requests tab shows after a search. */
export interface DsarSearchResult {
  counts: DsarCounts;
  /** Most recent matching events, newest first. */
  recent: DsarMention[];
}

/** What a redaction changed, by table: also every member's notifications about the subject. */
export interface DsarRedactionCounts extends DsarCounts {
  notifications: number;
}

/** `dsar.export` and `dsar.redaction` summaries (D-95: no person, no subject key). */
export function dsarExportSummary(counts: DsarCounts): string {
  return `Subject access export for one subject: ${plural(counts.events, 'event')}, ${plural(counts.runs, 'run')}`;
}

export function dsarRedactionSummary(reason: DsarReason, counts: DsarCounts): string {
  return `Personal data redacted for one subject (${dsarReasonLabel(reason)}): ${plural(counts.ledger, 'ledger payload')}, ${plural(counts.events, 'event')}`;
}

export function dsarTotal(counts: DsarCounts): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** The confirmation text of the redaction dialog (prototype gov-pages.md §1.5). */
export function dsarRedactDescription(query: string, counts: DsarCounts): string {
  const deletes =
    counts.shadowRuns > 0 ? ` Deletes ${plural(counts.shadowRuns, 'shadow run')}.` : '';
  return `Removes personal fields matching “${query}” from ${plural(counts.events, 'event')}, ${plural(counts.runs, 'run')}, ${plural(counts.agentTurns, 'agent turn')}, ${plural(counts.approvals, 'approval')}, ${plural(counts.handoffs, 'hand-off')} and ${plural(counts.ledger, 'ledger payload')}.${deletes} This cannot be undone.`;
}
