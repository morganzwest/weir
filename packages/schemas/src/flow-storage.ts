// Flow storage inputs and views (SPEC FR-60, FR-65, FR-66, FR-68, FR-69; D-12, D-30, D-101).
// The services in @weir/core parse their inputs with these schemas; the builder and the Flows
// page use the same schemas and copy for their forms.

import { z } from 'zod';
import {
  DEFAULT_FLOW_SETTINGS,
  type FlowDefinition,
  type FlowDraft,
  type FlowStatus,
  type FlowTrigger,
  flowDraftSchema,
  type TriggerKind,
} from './flow';

/** D-101 limits. */
export const FLOW_STORAGE_LIMITS = {
  nameMin: 3,
  nameMax: 100,
  descriptionMax: 500,
  noteMax: 500,
  /** The Flows list is not paged; a workspace shows at most this many flows. */
  listMax: 1000,
  searchMax: 200,
} as const;

/** Copy for flow storage outcomes (prototype build-pages §2, §3.9, §3.10; D-30, D-101). */
export const FLOW_STORAGE_COPY = {
  nameShort: 'Give the flow a name of at least 3 characters.',
  nameLong: `Flow names can be at most ${FLOW_STORAGE_LIMITS.nameMax} characters.`,
  descriptionLong: `Descriptions can be at most ${FLOW_STORAGE_LIMITS.descriptionMax} characters.`,
  noteLong: `Change notes can be at most ${FLOW_STORAGE_LIMITS.noteMax} characters.`,
  notFound: 'Flow not found. It may have been deleted or belong to another workspace.',
  versionNotFound: 'This version of the flow does not exist.',
  draftConflict: 'Someone saved a newer version of this draft. Reload to see it.',
  draftInvalid: 'The draft could not be saved. Fix the fields listed in errors and try again.',
  publishInvalid:
    'Fix errors before publishing. Published versions are immutable, so they must be valid.',
  nothingToPublish: (version: number) =>
    `Nothing to publish: the draft is the same as v${version}.`,
  pauseDraft: 'Publish this flow before pausing it.',
  alreadyPaused: 'This flow is already paused.',
  notPaused: 'This flow is not paused.',
  confirmName: 'Type the flow name exactly to confirm.',
} as const;

const trimmed = (schema: z.ZodString) => z.string().trim().pipe(schema);

export const flowNameSchema = trimmed(
  z
    .string()
    .min(FLOW_STORAGE_LIMITS.nameMin, FLOW_STORAGE_COPY.nameShort)
    .max(FLOW_STORAGE_LIMITS.nameMax, FLOW_STORAGE_COPY.nameLong),
);

export const flowDescriptionSchema = trimmed(
  z.string().max(FLOW_STORAGE_LIMITS.descriptionMax, FLOW_STORAGE_COPY.descriptionLong),
);

/** FR-66 change note. Optional (D-352): an empty note is stored as ''. */
export const publishNoteSchema = trimmed(
  z.string().max(FLOW_STORAGE_LIMITS.noteMax, FLOW_STORAGE_COPY.noteLong),
);

const revisionSchema = z.number().int().min(1);

/** New flow (prototype "New flow" dialog): the builder sends the starting draft. */
export const createFlowSchema = z.strictObject({
  name: flowNameSchema,
  description: flowDescriptionSchema.optional(),
  draft: flowDraftSchema,
});
export type CreateFlowInput = z.input<typeof createFlowSchema>;

/** FR-65 draft save. `name` and `description` are optional so a canvas save leaves them alone. */
export const saveFlowDraftSchema = z.strictObject({
  expectedRevision: revisionSchema,
  draft: flowDraftSchema,
  name: flowNameSchema.optional(),
  description: flowDescriptionSchema.optional(),
});
export type SaveFlowDraftInput = z.input<typeof saveFlowDraftSchema>;

/** FR-66 publish: the revision the editor saw and the optional change note (D-352). */
export const publishFlowSchema = z.strictObject({
  expectedRevision: revisionSchema,
  note: publishNoteSchema.default(''),
});
export type PublishFlowInput = z.input<typeof publishFlowSchema>;

/** FR-68 restore a version into the draft. */
export const restoreFlowVersionSchema = z.strictObject({
  expectedRevision: revisionSchema,
  version: z.number().int().min(1),
});
export type RestoreFlowVersionInput = z.input<typeof restoreFlowVersionSchema>;

/** FR-69 delete with typed confirmation of the name (D-12). */
export const deleteFlowSchema = z.strictObject({
  confirmName: z.string().max(FLOW_STORAGE_LIMITS.nameMax + 50),
});
export type DeleteFlowInput = z.input<typeof deleteFlowSchema>;

export const FLOW_LIST_FILTERS = ['all', 'active', 'paused', 'draft'] as const;
export type FlowListFilter = (typeof FLOW_LIST_FILTERS)[number];

export const listFlowsSchema = z.strictObject({
  status: z.enum(FLOW_LIST_FILTERS).default('all'),
  search: z.string().trim().max(FLOW_STORAGE_LIMITS.searchMax).default(''),
});
export type ListFlowsInput = z.input<typeof listFlowsSchema>;

/** The trigger shown in lists: the live version's, or the draft's before the first publish. */
export interface FlowTriggerView {
  kind: TriggerKind;
  name: string;
}

/** One row of the Flows list (prototype build-pages §2). */
export interface FlowSummary {
  id: string;
  workspaceId: string;
  name: string;
  description: string;
  status: FlowStatus;
  /** The live version; null until the first publish. */
  currentVersion: number | null;
  trigger: FlowTriggerView;
  /** The draft differs from the live version (D-30 "Unpublished changes"). Always true for drafts. */
  hasUnpublishedChanges: boolean;
  updatedAt: string;
  /** Who published the live version (null for drafts or when the user is gone). */
  publishedBy: string | null;
  publishedAt: string | null;
}

export interface FlowCounts {
  all: number;
  active: number;
  paused: number;
  draft: number;
}

export interface FlowList {
  flows: FlowSummary[];
  counts: FlowCounts;
}

/** The builder's view of one flow. */
export interface FlowDetail extends FlowSummary {
  draft: FlowDraft;
  draftRevision: number;
  draftHash: string;
  /** Hash of the live version, null until the first publish. */
  definitionHash: string | null;
  createdAt: string;
  createdBy: string | null;
}

/** One row of the version history sheet (FR-68). */
export interface FlowVersionSummary {
  flowId: string;
  version: number;
  note: string;
  definitionHash: string;
  publishedBy: string | null;
  publishedAt: string;
  /** The flow's live version. */
  live: boolean;
}

export interface FlowVersionDetail extends FlowVersionSummary {
  definition: FlowDefinition;
}

const TRIGGER_LABELS: Record<TriggerKind, string> = {
  contract: 'Contract',
  event: 'Event',
  webhook: 'Webhook',
  schedule: 'Schedule',
  flow: 'Called by a flow',
};

/** Name of the trigger step: `{Kind}: {event name}` or `Schedule: {cron}` (build-pages §2.1). */
export function triggerStepName(trigger: Pick<FlowTrigger, 'kind' | 'name' | 'cron'>): string {
  const label = TRIGGER_LABELS[trigger.kind];
  const what = trigger.kind === 'schedule' ? (trigger.cron ?? trigger.name) : trigger.name;
  return `${label}: ${what}`.slice(0, 80);
}

/**
 * A blank draft: the trigger step only, default settings (build-pages §2.1 "Blank / Just the
 * trigger"). The builder adds template steps on top.
 */
export function blankFlowDraft(trigger: FlowDraft['trigger']): FlowDraft {
  const cfg: Record<string, unknown> = { kind: trigger.kind, name: trigger.name };
  if (trigger.contractId !== undefined) cfg.contractId = trigger.contractId;
  if (trigger.cron !== undefined) cfg.cron = trigger.cron;
  if (trigger.filter !== undefined) cfg.filter = trigger.filter;
  if (trigger.fields !== undefined) cfg.fields = trigger.fields;
  return {
    schemaVersion: 1,
    trigger: { ...trigger },
    settings: { ...DEFAULT_FLOW_SETTINGS },
    nodes: [{ id: 'n1', type: 'trigger', name: triggerStepName(trigger), x: 400, y: 40, cfg }],
    edges: [],
  };
}
