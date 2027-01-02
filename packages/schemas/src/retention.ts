// Retention (T6.3, SPEC FR-96, D-34, D-151; prototype gov-pages §1.6): the Retention tab's form,
// its copy, and the nightly sweep's counts and ledger summary. The ranges come from POLICY_LIMITS
// so the tab, the Guardrails form and the gateway agree.

import { z } from 'zod';
import { POLICY_LIMITS, type Retention, retentionSchema } from './policy';

/** The Retention tab's save: the three periods, legal hold and the version the form was read at. */
export const updateRetentionSchema = z.strictObject({
  expectedUpdatedAt: z.string().min(1).max(40),
  retention: retentionSchema,
  legalHold: z.boolean(),
  /**
   * The typed confirmation (RETENTION_CONFIRM_WORD). Required when the save makes the sweep
   * redact sooner (a shorter period or lifting legal hold), because redaction is irreversible.
   */
  confirm: z.string().max(40).optional(),
});
export type UpdateRetentionInput = z.infer<typeof updateRetentionSchema>;

/** What the tab shows and the form edits. */
export interface RetentionSettings {
  retention: Retention;
  legalHold: boolean;
}

/** `retention.updated` payload (prototype names): before and after of the four values. */
export interface RetentionLedgerValues {
  ledger: number;
  payloads: number;
  transcripts: number;
  hold: boolean;
}

export const retentionLedgerValues = (s: RetentionSettings): RetentionLedgerValues => ({
  ledger: s.retention.ledgerYears,
  payloads: s.retention.payloadDays,
  transcripts: s.retention.transcriptDays,
  hold: s.legalHold,
});

export const sameRetention = (a: RetentionSettings, b: RetentionSettings): boolean =>
  a.legalHold === b.legalHold &&
  a.retention.ledgerYears === b.retention.ledgerYears &&
  a.retention.payloadDays === b.retention.payloadDays &&
  a.retention.transcriptDays === b.retention.transcriptDays;

/** What the Retention tab asks to be typed before a save that redacts sooner (D-156). */
export const RETENTION_CONFIRM_WORD = 'REDACT';

/**
 * What saving `after` over `before` would make the nightly sweep redact sooner, in the words the
 * confirmation uses; empty when nothing (D-156). A non-empty list needs RETENTION_CONFIRM_WORD.
 */
export function retentionRedactsSooner(
  before: RetentionSettings,
  after: RetentionSettings,
): string[] {
  const out: string[] = [];
  if (after.retention.payloadDays < before.retention.payloadDays) {
    out.push(`event and run payloads older than ${after.retention.payloadDays} days`);
  }
  if (after.retention.transcriptDays < before.retention.transcriptDays) {
    out.push(`conversation transcripts older than ${after.retention.transcriptDays} days`);
  }
  if (before.legalHold && !after.legalHold) out.push('everything held back during the hold');
  return out;
}

/** Rows one sweep changed in one workspace, per table (D-151). */
export interface RetentionSweepCounts {
  events: number;
  /** Runs whose `wait_for` was scrubbed (D-156). */
  runs: number;
  steps: number;
  approvals: number;
  agentTurns: number;
  messages: number;
  /** D-290: agent test runs deleted (their results go with them). */
  agentTestRuns: number;
  /** D-320: shadow runs deleted (they hold a copy of the guest conversation). */
  shadowRuns: number;
  /** Hand-offs whose reason and summary were cleared. */
  handoffs: number;
  /** Error texts cleared, one per run and one per step that had one. */
  errors: number;
  notifications: number;
  ledgerPayloads: number;
}

export const EMPTY_SWEEP_COUNTS: Readonly<RetentionSweepCounts> = Object.freeze({
  events: 0,
  runs: 0,
  steps: 0,
  approvals: 0,
  agentTurns: 0,
  messages: 0,
  agentTestRuns: 0,
  shadowRuns: 0,
  handoffs: 0,
  errors: 0,
  notifications: 0,
  ledgerPayloads: 0,
});

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** `retention.swept` summary: counts only, never personal data (D-95). */
export function retentionSweepSummary(c: {
  payloadRows: number;
  transcriptRows: number;
  ledgerPayloads: number;
  /** Named only when there are any. */
  errors: number;
}): string {
  const errors = c.errors > 0 ? `, ${plural(c.errors, 'error text')}` : '';
  return `Retention sweep: ${plural(c.payloadRows, 'payload row')}, ${plural(
    c.transcriptRows,
    'transcript row',
  )}${errors}, ${plural(c.ledgerPayloads, 'ledger payload')} redacted`;
}

/** Copy of the Retention tab (prototype gov-pages §1.6). */
export const RETENTION_COPY = {
  title: 'Retention',
  description: 'How long each kind of data is kept in this workspace',
  ledgerLabel: 'Ledger entries',
  ledgerHint: 'Digests are kept for the full period even when payloads are redacted.',
  payloadsLabel: 'Event and run payloads (days)',
  transcriptsLabel: 'Conversation transcripts (days)',
  holdLabel: 'Legal hold',
  holdSwitch: 'Suspend deletion for this workspace',
  save: 'Save retention',
  saved: 'Retention saved',
  savedDetail: 'Recorded on the ledger.',
  noChanges: 'No changes to save',
  invalid: 'Check the values',
  invalidDetail: `Payloads ${POLICY_LIMITS.payloadDays.min} to ${POLICY_LIMITS.payloadDays.max} days, transcripts ${POLICY_LIMITS.transcriptDays.min} to ${POLICY_LIMITS.transcriptDays.max} days.`,
  changed: 'Retention was changed by someone else. Reload to see the latest values.',
  confirmNeeded: `Type ${RETENTION_CONFIRM_WORD} to confirm`,
  summary: 'Retention updated',
} as const;
