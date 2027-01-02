// Run lifecycle copy and ledger summaries (SPEC FR-70..77, §6.6; D-95, D-104). Shared by the engine
// (packages/engine), which advances runs, and the run actions in packages/core (cancel, retry from
// the failed step, replay on the latest version), so both write the same words to the ledger.
//
// Summaries name flows and steps (things a tenant named) but never a person, an error message or
// step data: errors can quote user code or connector responses, so they live in the redactable
// payload and in `runs.error` / `steps.error` only (D-95, D-104).

import type { NodeType } from './flow-graph';

/** SPEC FR-74 run statuses (the database check constraint uses the same list). */
export const RUN_STATUSES = [
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
  'rejected',
  'cancelled',
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** Runs that hold or wait for a concurrency slot (FR-76) and may be cancelled (FR-75). */
export const ACTIVE_RUN_STATUSES = ['queued', 'running', 'waiting'] as const;
/** Runs that started and have not finished: they count toward the flow's concurrency (FR-76). */
export const IN_FLIGHT_RUN_STATUSES = ['running', 'waiting'] as const;
/** Statuses a run finishes with (`ended_at` set). */
export const FINAL_RUN_STATUSES = ['completed', 'failed', 'rejected', 'cancelled'] as const;
export type FinalRunStatus = (typeof FINAL_RUN_STATUSES)[number];

export const isActiveRunStatus = (status: string): boolean =>
  (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);

/** Who did something to a run, by kind only (D-95): the actor's label stays in the actor. */
const ACTOR_NOUN: Readonly<Record<string, string>> = {
  human: 'a person',
  api: 'an API key',
  api_key: 'an API key',
  agent: 'an agent',
  system: 'the system',
};

export const actorNoun = (kind: string): string => ACTOR_NOUN[kind] ?? 'the system';

/** User-facing copy of the run lifecycle (British English, sentence case, no personal data). */
export const RUN_COPY = {
  notFound: 'Run not found.',
  cancelled: (actorKind: string) => `Cancelled by ${actorNoun(actorKind)}`,
  /** ADR 0006 section 6: the run was unfinished in a backup that was restored. */
  cancelledAfterRestore: 'Cancelled after a restore',
  timedOut: (minutes: number) => `Run timed out after ${minutes} min`,
  alreadyFinished: 'This run has already finished.',
  retryNotFailed: 'Only a failed run can be retried.',
  retryNoFailedStep: 'This run has no failed step to retry.',
  replayActive: 'This run is still active. Cancel it or wait for it to finish before replaying.',
  replayUnpublished: 'Publish this flow before replaying its runs.',
  replayDeleted: 'This flow was deleted, so its runs cannot be replayed.',
  invalidSnapshot: 'This run cannot continue: its flow definition is not valid.',
  noHandler: (type: NodeType) => `This engine cannot run ${type} steps yet.`,
  unexpected: 'The step failed unexpectedly. The engine logs have the details.',
  stepTimedOut: (seconds: number) => `The step did not finish within ${seconds} s.`,
  log: {
    started: 'Step started',
    attemptStarted: (attempt: number) => `Attempt ${attempt} started`,
    attemptFailed: (attempt: number, error: string) => `Attempt ${attempt} failed: ${error}`,
    retrying: (seconds: number) => `Retrying in ${seconds}s (backoff)`,
    completed: 'Completed, checkpoint saved',
    sleeping: (until: string) => `Sleeping until ${until}`,
    woke: 'Delay finished',
    waiting: (type: 'approval' | 'wait') =>
      type === 'approval' ? 'Waiting for a person to decide' : 'Waiting for an event',
    resumed: 'Resumed',
    manualRetry: (actorKind: string, memoised: number) =>
      `Manual retry by ${actorNoun(actorKind)}; ${memoised} earlier ${memoised === 1 ? 'step' : 'steps'} memoised`,
    cancelled: (actorKind: string) => `Cancelled by ${actorNoun(actorKind)}`,
    timedOut: (minutes: number) => `Run timed out after ${minutes} min`,
  },
} as const;

/** `850 ms`, `12 s`, `4 min 12 s`, `3 h 5 min`, `2 d 4 h`. */
export function formatRunDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms));
  if (total < 1000) return `${total} ms`;
  const seconds = Math.floor(total / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

/** "v3", or "Draft (rev 4)" for a draft test run (D-16). */
export function runVersionLabel(flowVersion: number | null, draftRevision: number | null): string {
  if (flowVersion !== null) return `v${flowVersion}`;
  return draftRevision !== null ? `Draft (rev ${draftRevision})` : 'Draft';
}

/** Ledger summaries of the run lifecycle (SPEC §6.6, prototype copy without names or errors). */
export const RUN_SUMMARY = {
  started: (flow: string, version: string, eventName: string) =>
    `${flow} ${version} started by ${eventName}`,
  finished: (flow: string, status: FinalRunStatus, durationMs: number | null) =>
    durationMs === null
      ? `${flow} ${status}`
      : `${flow} ${status} in ${formatRunDuration(durationMs)}`,
  resumed: (flow: string, step: string) => `${flow} resumed from ${step}`,
  replayed: (flow: string, version: string) => `${flow} replayed on ${version}`,
  stepCompleted: (step: string) => `${step} completed`,
  stepRetry: (step: string, attempt: number) => `${step} attempt ${attempt} failed, retrying`,
  stepFailed: (step: string, attempts: number) =>
    `${step} failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`,
} as const;
