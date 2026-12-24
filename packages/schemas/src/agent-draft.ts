// Draft agent versions (D-322). An owner or builder may change a model-driven agent's
// configuration (the Configuration tab: model, prompt, temperature, tokens, budget, tool calls,
// reply style and voice, the hand-off switch) as one draft per agent. Guests never see a draft:
// live turns and flow steps always read the published configuration. Only the Playground (when
// the draft is chosen) and Shadow mode run it. Publishing makes it the next version; discarding
// deletes it. Knowledge, contract grants and subscriptions are not part of a draft: a draft
// always reads the agent's live access (the Access tab saves those straight away).
//
// The ledger records a draft by IDs, versions and the names of the settings it changes, never
// the prompt or style text (D-95, D-120). Everything here is pure.

import { z } from 'zod';
import { agentVersionNoteSchema, updateAgentSchema } from './agent';
import {
  type AgentDiffEntry,
  type AgentSnapshot,
  diffAgentSnapshots,
  type LlmAgentSnapshot,
} from './agent-version';

/** Copy for drafts (British English, sentence case, no em dashes). */
export const AGENT_DRAFT_COPY = {
  badge: 'Draft, not live',
  basedOn: (version: number) => `Started from version ${version}`,
  hint: 'Guests never see a draft. Try it in the Playground or in Shadow mode, then publish it.',
  saveAsDraft: 'Save as draft',
  saveDraft: 'Save draft',
  publish: 'Publish draft',
  discard: 'Discard draft',
  publishTitle: 'Publish this draft?',
  publishBody: (next: number) =>
    `The draft becomes version ${next} and the agent's next turn uses it. Flows that use this agent do not need to change.`,
  liveMoved: (base: number, live: number) =>
    `Version ${live} went live after this draft was started from version ${base}. Publishing replaces those settings with the draft's.`,
  discardTitle: 'Discard this draft?',
  discardBody:
    "The draft's changes are deleted. The live configuration stays as it is, and this cannot be undone.",
  saved: 'Draft saved',
  savedHint: 'Guests still get the live version. Try the draft in the Playground or Shadow mode.',
  published: (version: number) => `Draft published as version ${version}`,
  discarded: 'Draft discarded',
  notFound: 'This agent has no draft.',
  changed: 'The draft was changed in another tab or by someone else. Reload to see it.',
  exists: 'This agent already has a draft. Reload to edit it.',
  sameAsLive:
    'The draft is the same as the live configuration. There is nothing to publish, so discard it instead.',
  nothingToSave: 'Nothing differs from the live configuration, so there is no draft to save.',
  notModel: 'Only agents with a model have drafts. A Jev follows its rules.',
  /** The version picker's label for the draft: the number it would get if published now. */
  versionLabel: (next: number) => `v${next} (draft)`,
  playgroundLive: 'Live version',
  playgroundDraft: 'Draft',
  playgroundDraftHint: 'Replies come from the draft. Guests still get the live version.',
} as const;

/** ISO 8601 `updated_at` of the draft the editor started from; null when it started from none. */
const expectedDraftUpdatedAt = z.string().min(1).max(40).nullable();

/**
 * "Save draft" / "Save as draft": the Configuration tab's values, as a save would send them,
 * without the live agent's `expectedUpdatedAt` (a draft never changes the agent row) or a note.
 */
export const saveAgentDraftSchema = updateAgentSchema
  .omit({ expectedUpdatedAt: true, note: true })
  .extend({ expectedDraftUpdatedAt });
export type SaveAgentDraftInput = z.input<typeof saveAgentDraftSchema>;

/** "Publish draft": the draft the person saw, and the note on the version it creates. */
export const publishAgentDraftSchema = z.strictObject({
  expectedDraftUpdatedAt: z.string().min(1).max(40),
  note: agentVersionNoteSchema.optional(),
});
export type PublishAgentDraftInput = z.input<typeof publishAgentDraftSchema>;

/** "Discard draft": the draft the person saw. */
export const discardAgentDraftSchema = z.strictObject({
  expectedDraftUpdatedAt: z.string().min(1).max(40),
});
export type DiscardAgentDraftInput = z.input<typeof discardAgentDraftSchema>;

/**
 * The draft as it runs and as it is compared: its own settings with the agent's live knowledge,
 * contract grants and subscriptions (D-322: those are not drafted).
 */
export function withLiveAccess(draft: LlmAgentSnapshot, live: AgentSnapshot): LlmAgentSnapshot {
  return {
    ...draft,
    contracts: live.contracts,
    knowledge: live.knowledge,
    subscribes: live.subscribes,
  };
}

/** What the draft changes against the live configuration, as the History tab shows a diff. */
export function agentDraftChanges(live: AgentSnapshot, draft: LlmAgentSnapshot): AgentDiffEntry[] {
  return diffAgentSnapshots(live, withLiveAccess(draft, live));
}

/** The names of the settings a draft changes (`systemPrompt`, `replyStyle.tone`): the ledger. */
export function agentDraftFields(live: AgentSnapshot, draft: LlmAgentSnapshot): string[] {
  return agentDraftChanges(live, draft).map((entry) => entry.key);
}

/** The ledger payload of `agent.draft_saved`, `agent.draft_published` and `agent.draft_discarded`. */
export function agentDraftLedgerPayload(input: {
  baseVersion: number | null;
  fields: readonly string[];
  version?: number;
}): Record<string, unknown> {
  return {
    baseVersion: input.baseVersion,
    fields: [...input.fields],
    ...(input.version === undefined ? {} : { version: input.version }),
  };
}
