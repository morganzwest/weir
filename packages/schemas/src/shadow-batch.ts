// Batch Shadow (D-323): many handled HubSpot tickets replayed against one agent version (live, a
// saved version or the draft), each as a normal shadow run (D-320), grouped under a batch with
// one score. A batch picks its tickets from an inbox's closed conversations in a date range, or
// from a pasted list, or copies another batch's tickets (to compare two versions on the same
// tickets). The engine imports the tickets one at a time and queues their runs; the summary is
// worked out from the runs, so verdict changes on a run count at once.
//
// Guest text never reaches the ledger, logs or spans: `agent.shadow_batch_started` carries IDs and
// counts only. Copy is British English, sentence case, no em dashes. Pure.

import { z } from 'zod';
import { typeIdString } from './event';
import {
  parseShadowTicketRef,
  SHADOW_LIMITS,
  type ShadowResult,
  type ShadowTally,
  type ShadowVerdict,
  shadowVerdict,
  teamDelayMs,
} from './shadow';

export const SHADOW_BATCH_LIMITS = {
  /** Tickets in one batch. */
  tickets: 30,
  /** Days a closed-date range may span. */
  rangeDays: 92,
  /** Characters of the pasted ticket list. */
  listChars: 30 * (SHADOW_LIMITS.refChars + 2),
  /** Replies the summary lists, worst first. */
  replies: 60,
  /** Minutes a ticket that is already being replayed waits before the batch tries it again. */
  retryMinutes: 2,
  /** Times a batch looks again for tickets that were busy, before it skips them. */
  retries: 30,
} as const;

/** Where a batch's tickets came from. */
export const SHADOW_BATCH_SOURCES = ['inbox', 'tickets', 'batch'] as const;
export type ShadowBatchSource = (typeof SHADOW_BATCH_SOURCES)[number];

/** `queued` until the engine starts it, `importing` while it reads tickets, then `started`. */
export const SHADOW_BATCH_STATUSES = ['queued', 'importing', 'started', 'failed'] as const;
export type ShadowBatchStatus = (typeof SHADOW_BATCH_STATUSES)[number];

/** One ticket of a batch: waiting, its run queued, or skipped with the reason (system copy). */
export const shadowBatchItemSchema = z.strictObject({
  /** The ticket field's value (`20000000013` or `hubspot-<portal>-<thread>`); null for a copy. */
  ref: z.string().max(SHADOW_LIMITS.refChars).nullable(),
  /** For a batch copied from another: the run whose thread is replayed again. */
  sourceRunId: typeIdString('shr').nullable(),
  state: z.enum(['pending', 'queued', 'skipped']),
  runId: typeIdString('shr').nullable(),
  reason: z.string().max(300).nullable(),
  /** Times the ticket was found busy (being replayed for this agent already). */
  waits: z.number().int().min(0).max(1_000).default(0),
});
export type ShadowBatchItem = z.output<typeof shadowBatchItemSchema>;

/** Stored items read back; an item that no longer parses is dropped (never throws). */
export function readShadowBatchItems(value: unknown): ShadowBatchItem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = shadowBatchItemSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

export const SHADOW_BATCH_COPY = {
  start: 'Shadow many tickets',
  startHint:
    'Replay up to 30 handled tickets against this agent and get one score. Nothing is sent and nothing is written to HubSpot.',
  fromInbox: 'Closed conversations in an inbox',
  fromList: 'A list of ticket IDs',
  inboxLabel: 'Inbox',
  inboxPlaceholder: 'Choose an inbox',
  noInboxes: 'This HubSpot account has no inboxes Weir can read.',
  closedFrom: 'Closed from',
  closedTo: 'Closed to',
  count: 'How many',
  countHint: 'The newest closed conversations in the range, up to 30.',
  listLabel: 'HubSpot tickets',
  listHint: 'One ticket ID or address per line, up to 30.',
  versionLabel: 'Agent version',
  submit: 'Start batch',
  listEmpty: 'Paste at least one HubSpot ticket ID or address.',
  listTooMany: `Paste at most ${SHADOW_BATCH_LIMITS.tickets} tickets.`,
  listInvalid: (n: number) =>
    n === 1
      ? '1 line is not a HubSpot ticket ID, ticket address or conversation ID.'
      : `${n} lines are not HubSpot ticket IDs, ticket addresses or conversation IDs.`,
  rangeInvalid: 'Choose a start date on or before the end date.',
  rangeTooLong: `Choose a range of at most ${SHADOW_BATCH_LIMITS.rangeDays} days.`,
  countInvalid: `Choose between 1 and ${SHADOW_BATCH_LIMITS.tickets} tickets.`,
  noTickets: 'No closed conversations in that inbox and date range.',
  notFound: 'Shadow batch not found.',
  budget: 'The agent reached its daily budget, so this ticket was not replayed.',
  busy: 'This ticket was still being replayed for this agent, so it was skipped.',
  sourceMissing: 'The run to copy no longer exists.',
  title: (agent: string, label: string) => `${agent} · ${label}: shadow batch`,
  progress: (done: number, total: number) => `${done} of ${total} tickets done`,
  importing: (queued: number, total: number) =>
    `Reading tickets from HubSpot: ${queued} of ${total}`,
  shareLabel: 'Same or better than the team',
  firstReply: 'First reply',
  firstReplyValue: (agent: string, team: string) => `${agent} vs the team's ${team}`,
  noFirstReply: 'Not known yet',
  cost: 'Cost',
  worstFirst: 'Replies, worst first',
  noReplies: 'No replies written yet.',
  openRun: 'Open',
  skipped: 'Skipped',
  runAgain: 'Run these tickets again',
  runAgainHint: 'Replays the same tickets with another version, without reading HubSpot again.',
  compareWith: 'Compared with',
  recent: 'Recent batches',
  safety: 'Nothing was sent to the guests and nothing was written to HubSpot.',
} as const;

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01');

const versionChoice = {
  /** A saved version (D-261); the live one when omitted. */
  agentVersion: z.number().int().min(1).optional(),
  /** D-322: the agent's draft (wins over `agentVersion`). */
  draft: z.boolean().optional(),
};

/** "Shadow many tickets" on the Agent page. */
export const startShadowBatchSchema = z.discriminatedUnion('source', [
  z.strictObject({
    source: z.literal('inbox'),
    agentId: typeIdString('ag'),
    inboxId: z.string().regex(/^\d{1,30}$/, 'Choose an inbox'),
    /** The inbox's name as listed, for the batch title. */
    inboxName: z.string().trim().min(1).max(200),
    closedFrom: dateSchema,
    closedTo: dateSchema,
    count: z
      .number()
      .int()
      .min(1, SHADOW_BATCH_COPY.countInvalid)
      .max(SHADOW_BATCH_LIMITS.tickets, SHADOW_BATCH_COPY.countInvalid),
    ...versionChoice,
  }),
  z.strictObject({
    source: z.literal('tickets'),
    agentId: typeIdString('ag'),
    tickets: z.string().max(SHADOW_BATCH_LIMITS.listChars, SHADOW_BATCH_COPY.listTooMany),
    ...versionChoice,
  }),
]);
export type StartShadowBatchInput = z.input<typeof startShadowBatchSchema>;
export type StartShadowBatch = z.output<typeof startShadowBatchSchema>;

/** "Run these tickets again": the same tickets with another version. */
export const rerunShadowBatchSchema = z.strictObject(versionChoice);
export type RerunShadowBatchInput = z.input<typeof rerunShadowBatchSchema>;

/** `agent.shadow_batch` job payload: import the batch's tickets and queue their runs. */
export const shadowBatchJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  batchId: typeIdString('shb'),
});
export type ShadowBatchJob = z.infer<typeof shadowBatchJobSchema>;

/**
 * The pasted list: one ticket per line (commas and spaces also separate), duplicates removed.
 * `invalid` counts the parts that are not a ticket ID, ticket address or conversation ID.
 */
export function parseShadowTicketList(text: string): { refs: string[]; invalid: number } {
  const parts = text
    .split(/[\s,;]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const refs: string[] = [];
  let invalid = 0;
  for (const part of parts) {
    if (!parseShadowTicketRef(part)) {
      invalid += 1;
      continue;
    }
    if (!refs.includes(part)) refs.push(part);
  }
  return { refs, invalid };
}

const DAY_MS = 86_400_000;

/**
 * The closed-date range as instants: from the start of `from` to the end of `to`, in UTC. Null
 * when `from` is after `to` or the range is longer than SHADOW_BATCH_LIMITS.rangeDays.
 */
export function shadowBatchRange(
  from: string,
  to: string,
): { from: Date; to: Date } | { error: string } {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isNaN(start) || Number.isNaN(end) || start > end) {
    return { error: SHADOW_BATCH_COPY.rangeInvalid };
  }
  if ((end - start) / DAY_MS + 1 > SHADOW_BATCH_LIMITS.rangeDays) {
    return { error: SHADOW_BATCH_COPY.rangeTooLong };
  }
  return { from: new Date(start), to: new Date(end + DAY_MS - 1) };
}

// ---------------------------------------------------------------------------------------------
// The summary

/** What the summary reads of one run. */
export interface ShadowBatchRunInput {
  id: string;
  title: string;
  ticketId: string | null;
  status: 'queued' | 'running' | 'completed' | 'failed';
  costMicroPence: number;
  exchanges: readonly {
    index: number;
    guest: { at: string };
    team: { at: string } | null;
    result: Pick<ShadowResult, 'status' | 'verdict' | 'override' | 'why' | 'latencyMs'> | null;
  }[];
}

/** One reply in the "worst first" list. */
export interface ShadowBatchReply {
  runId: string;
  title: string;
  ticketId: string | null;
  /** 0-based guest message index. */
  index: number;
  verdict: ShadowVerdict;
  why: string | null;
}

export interface ShadowBatchSummary {
  /** Tickets in the batch (skipped ones included). */
  total: number;
  /** Tickets whose run finished (completed or failed) or that were skipped. */
  done: number;
  skipped: number;
  tally: Pick<ShadowTally, 'same' | 'better' | 'worse' | 'handoff'>;
  /** Replies with a verdict. */
  judged: number;
  /** Share of judged replies that were the same or better (0 to 1), or null before any. */
  sameOrBetter: number | null;
  /** Average time to the first reply of each ticket: the agent's and the team's, in ms. */
  firstReply: { agentMs: number; teamMs: number; tickets: number } | null;
  costMicroPence: number;
  /** Worst first: worse, then would have handed off, then same, then better. */
  replies: ShadowBatchReply[];
}

const VERDICT_RANK: Readonly<Record<ShadowVerdict, number>> = {
  worse: 0,
  handoff: 1,
  same: 2,
  better: 3,
};

/** The batch's score from its runs (verdict changes on a run count). */
export function shadowBatchSummary(
  runs: readonly ShadowBatchRunInput[],
  items: { total: number; skipped: number },
): ShadowBatchSummary {
  const tally = { same: 0, better: 0, worse: 0, handoff: 0 };
  const replies: ShadowBatchReply[] = [];
  let agentMs = 0;
  let teamMs = 0;
  let timed = 0;
  let cost = 0;
  let finished = 0;
  for (const run of runs) {
    cost += run.costMicroPence;
    if (run.status === 'completed' || run.status === 'failed') finished += 1;
    for (const exchange of run.exchanges) {
      const result = exchange.result;
      if (result?.status !== 'done') continue;
      const verdict = shadowVerdict(result);
      if (!verdict) continue;
      tally[verdict] += 1;
      replies.push({
        runId: run.id,
        title: run.title,
        ticketId: run.ticketId,
        index: exchange.index,
        verdict,
        why: result.why,
      });
    }
    // First reply: the ticket's first guest message, when both the agent and the team answered it.
    const first = [...run.exchanges].sort((a, b) => a.index - b.index)[0];
    const team = first ? teamDelayMs(first) : null;
    if (first?.result?.status === 'done' && team !== null) {
      agentMs += first.result.latencyMs;
      teamMs += team;
      timed += 1;
    }
  }
  const judged = tally.same + tally.better + tally.worse + tally.handoff;
  replies.sort(
    (a, b) =>
      VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict] ||
      a.title.localeCompare(b.title) ||
      a.index - b.index,
  );
  return {
    total: items.total,
    done: finished + items.skipped,
    skipped: items.skipped,
    tally,
    judged,
    sameOrBetter: judged === 0 ? null : (tally.same + tally.better) / judged,
    firstReply:
      timed === 0
        ? null
        : {
            agentMs: Math.round(agentMs / timed),
            teamMs: Math.round(teamMs / timed),
            tickets: timed,
          },
    costMicroPence: cost,
    replies: replies.slice(0, SHADOW_BATCH_LIMITS.replies),
  };
}

/** `83%`: a share as a whole percentage. */
export function formatShare(share: number | null): string {
  return share === null ? 'No verdicts yet' : `${Math.round(share * 100)}%`;
}

/** The `agent.shadow_batch_started` payload: IDs and counts only, never ticket text. */
export function shadowBatchLedgerPayload(input: {
  batchId: string;
  agentVersion: number | null;
  draft: boolean;
  source: ShadowBatchSource;
  tickets: number;
  connectionId: string | null;
  inboxId: string | null;
  sourceBatchId: string | null;
}): Record<string, string | number | boolean | null> {
  return {
    batchId: input.batchId,
    agentVersion: input.agentVersion,
    ...(input.draft ? { draft: true } : {}),
    source: input.source,
    tickets: input.tickets,
    connectionId: input.connectionId,
    inboxId: input.inboxId,
    sourceBatchId: input.sourceBatchId,
  };
}
