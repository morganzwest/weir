// Run flow and For each calls (D-244 to D-249): the words the gateway router, the engine and the
// Run page use for a call and its child runs. Messages name flows, steps and input fields (things
// a tenant named) and never data values (golden rule 8).

import type { RunStatus } from './runs';

/** Why the gateway did not start a called flow (D-244, D-248). */
export const CALL_REFUSALS = [
  'parent_missing',
  'parent_ended',
  'not_found',
  'unpublished',
  'paused',
  'not_callable',
  'recursion',
  'too_deep',
  'invalid_input',
  'invalid_definition',
] as const;
export type CallRefusal = (typeof CALL_REFUSALS)[number];

/** What the router did with a call (`PublishResult.routed.call`). */
export type CallRouteResult =
  | { readonly status: 'started'; readonly runId: string }
  | { readonly status: 'refused'; readonly reason: CallRefusal; readonly message: string };

/** One item of a For each step's output (D-247). */
export interface ForeachItemResult {
  readonly index: number;
  readonly runId: string;
  readonly status: RunStatus;
  readonly output: unknown;
  readonly error: string | null;
}

/** A For each step's output (D-247). */
export interface ForeachOutput {
  readonly items: readonly ForeachItemResult[];
  readonly total: number;
  readonly completed: number;
  readonly failed: number;
}

export const CALL_COPY = {
  refused: {
    parentMissing: 'The calling run was not found in this workspace.',
    parentEnded: 'The calling run has already ended.',
    notFound: 'The flow this step runs no longer exists.',
    unpublished: (flow: string) => `${flow} is not published.`,
    paused: (flow: string) => `${flow} is paused.`,
    notCallable: (flow: string) =>
      `${flow} cannot be run by a step: give it a “Called by a flow” or contract trigger.`,
    recursion: (flow: string) =>
      `${flow} is already running in this chain of flows, so it cannot run again inside it.`,
    tooDeep: (hop: number, max: number) =>
      `Flows can call each other at most ${max} deep; this call would be ${hop}.`,
    invalidInput: (flow: string, detail: string) => `${flow} input is not valid: ${detail}`,
    wrongContract: (flow: string, contract: string) =>
      `${flow} must be called with its contract, ${contract}.`,
    invalidDefinition: (flow: string) => `${flow} cannot run: its definition is not valid.`,
  },
  step: {
    noContext: 'This engine cannot run flows from a step.',
    noPublisher: 'This engine cannot start flows.',
    notFound: 'The flow this step runs no longer exists.',
    notPublished: (flow: string) => `${flow} is not published.`,
    notCallable: (flow: string) =>
      `${flow} cannot be run by a step: give it a “Called by a flow” or contract trigger.`,
    started: (flow: string) => `Started ${flow}`,
    startedItems: (count: number, flow: string) =>
      `Started ${count} ${count === 1 ? 'run' : 'runs'} of ${flow}`,
    waiting: (flow: string) => `Waiting for ${flow} to finish`,
    waitingItems: (active: number, total: number, flow: string) =>
      `Waiting for ${active} of ${total} runs of ${flow}`,
    reused: (flow: string) => `${flow} already completed before this retry; kept its result`,
    finished: (flow: string, status: RunStatus) => `${flow} ${status}`,
    childFailed: (flow: string, status: RunStatus, error: string | null) =>
      error ? `${flow} ${status}: ${error}` : `${flow} ${status}.`,
    itemsFinished: (completed: number, total: number, flow: string) =>
      `${completed} of ${total} runs of ${flow} completed`,
    itemsFailed: (failed: number, total: number, first: number, error: string) =>
      `${failed} of ${total} ${total === 1 ? 'item' : 'items'} failed. Item ${first + 1}: ${error}`,
    blocked: (flow: string, reason: string) => `Gateway blocked the call to ${flow}: ${reason}`,
    refused: (flow: string, detail: string) => `Gateway refused the call to ${flow}: ${detail}`,
    notList: 'The list is not a list.',
    listMissing: (path: string) => `${path} was not found, so there is no list to go through.`,
    tooMany: (count: number, max: number) =>
      `The list has ${count} items; this step runs at most ${max}.`,
    duplicate: 'Already started by this attempt before an interruption; waiting for it',
    /** A child the parent waited for, stopped because the parent ended (D-246). */
    parentEnded: 'Cancelled: the run that started it ended.',
  },
  /** Run page. */
  page: {
    startedBy: 'Started by',
    childRuns: 'Child runs',
    item: (index: number) => `Item ${index + 1}`,
    noChildren: 'This run has not started any other runs.',
  },
} as const;
