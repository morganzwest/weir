// Batch Shadow (D-323): pure helpers for "Shadow many tickets" and the batch page. British
// English, sentence case, no em dashes.

import {
  formatShadowDuration,
  SHADOW_BATCH_COPY,
  type ShadowBatchStatus,
  type ShadowBatchSummary,
} from '@weir/schemas';

const DAY_MS = 86_400_000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** The dialog's starting range: the last seven days (UTC). */
export function defaultBatchRange(now: Date): { from: string; to: string } {
  return { from: isoDay(new Date(now.getTime() - 7 * DAY_MS)), to: isoDay(now) };
}

/** The batch page. */
export function batchHref(base: string, agentId: string, batchId: string): string {
  return `${base}/agents/${agentId}/shadow/${batchId}`;
}

/** The version a batch replayed. */
export function batchVersionLabel(batch: { agentVersion: number | null; draft: boolean }): string {
  if (batch.agentVersion === null) return batch.draft ? 'Draft' : 'Live';
  return batch.draft ? `Draft (from v${batch.agentVersion})` : `v${batch.agentVersion}`;
}

/** Whether the page should keep polling: tickets are being read or replies written. */
export function batchActive(batch: {
  status: ShadowBatchStatus;
  summary: Pick<ShadowBatchSummary, 'total' | 'done'>;
}): boolean {
  if (batch.status === 'failed') return false;
  return batch.status !== 'started' || batch.summary.done < batch.summary.total;
}

/** "Reading tickets from HubSpot: 2 of 4" while importing, then "1 of 4 tickets done". */
export function batchProgress(batch: {
  status: ShadowBatchStatus;
  summary: Pick<ShadowBatchSummary, 'total' | 'done'>;
  queued: number;
}): string {
  if (batch.status === 'queued' || batch.status === 'importing') {
    return SHADOW_BATCH_COPY.importing(batch.queued, batch.summary.total);
  }
  return SHADOW_BATCH_COPY.progress(batch.summary.done, batch.summary.total);
}

/** The average first reply against the team's. */
export function firstReplyText(first: ShadowBatchSummary['firstReply']): string {
  if (!first) return SHADOW_BATCH_COPY.noFirstReply;
  return SHADOW_BATCH_COPY.firstReplyValue(
    formatShadowDuration(first.agentMs),
    formatShadowDuration(first.teamMs),
  );
}
