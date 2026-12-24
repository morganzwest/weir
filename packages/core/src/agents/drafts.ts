// Draft agent versions (D-322): save the Configuration tab as a draft that guests never see,
// publish it as the agent's next version, or discard it. One draft per model-driven agent. Saving
// never touches the agent row, so live turns and flow steps keep the published configuration;
// only the Playground (when the draft is chosen) and Shadow mode run a draft.
//
// Every change needs `agents:write`, runs in withTenant() (golden rule 1) and writes its ledger
// entry in the same transaction (golden rule 3): `agent.draft_saved`, `agent.draft_published`
// (with the usual `agent.updated` before and after, as any configuration change writes) and
// `agent.draft_discarded`. The draft entries carry versions and the names of the changed settings
// only, never prompt or style text.

import {
  type AgentId,
  agentDrafts,
  type Tx,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  AGENT_DEFAULTS,
  AGENT_DRAFT_COPY,
  type AgentDetail,
  agentDraftFields,
  agentDraftLedgerPayload,
  Conflict,
  type DiscardAgentDraftInput,
  discardAgentDraftSchema,
  type LlmAgentSnapshot,
  NotFound,
  type PublishAgentDraftInput,
  publishAgentDraftSchema,
  readAgentSnapshot,
  type SaveAgentDraftInput,
  sameAgentSnapshot,
  saveAgentDraftSchema,
  withLiveAccess,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { type AgentActor, assertAgentAccess, assertAgentId } from './access';
import {
  type AgentDraftView,
  agentDraftView,
  liveAgentSnapshot,
  liveAgentVersion,
  readAgentDraft,
  type StoredAgentDraft,
} from './draft-store';
import { restoreSettings } from './history';
import {
  type AgentDeps,
  lockAgent,
  lockAnyAgent,
  nameConflicts,
  nextVoice,
  userOf,
} from './manage';
import { assertModelChoice } from './models';
import { loadAgentDetail } from './query';
import { recordAgentVersion } from './versions';
import { voicesById } from './voice-store';

/** The editor's copy must be the draft there is now (D-120 optimistic concurrency). */
function assertDraftUnchanged(
  draft: StoredAgentDraft | null,
  expected: string | null,
): asserts draft is StoredAgentDraft | null {
  if (expected === null) {
    if (draft) throw new Conflict(AGENT_DRAFT_COPY.exists);
    return;
  }
  if (!draft) throw new NotFound(AGENT_DRAFT_COPY.notFound);
  if (Date.parse(draft.updatedAt) !== Date.parse(expected)) {
    throw new Conflict(AGENT_DRAFT_COPY.changed);
  }
}

async function liveOrThrow(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const live = await liveAgentSnapshot(tx, workspaceId, agentId);
  if (live?.kind !== 'llm') throw new NotFound(AGENT_DRAFT_COPY.notModel);
  return live;
}

async function viewOrThrow(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const view = await agentDraftView(tx, workspaceId, agentId);
  if (!view) throw new NotFound(AGENT_DRAFT_COPY.notFound);
  return view;
}

/**
 * "Save as draft" and "Save draft" (D-322): the Configuration tab's values become the agent's
 * draft; the agent itself does not change. The model must be a priced chat model of a connected
 * provider, as for a save. A draft that equals the live configuration is refused. Writes
 * `agent.draft_saved` (versions and changed setting names). Needs `agents:write`.
 */
export async function saveAgentDraft(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: SaveAgentDraftInput,
  deps: AgentDeps = {},
): Promise<AgentDraftView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(
    saveAgentDraftSchema,
    input,
    'The draft could not be saved. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('agent.draft_save', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      // Locks the agent, so a publish and a save of the same draft run one after the other.
      const agent = await lockAgent(tx, workspaceId, agentId);
      const existing = await readAgentDraft(tx, workspaceId, agentId, { lock: true });
      assertDraftUnchanged(existing, parsed.expectedDraftUpdatedAt);
      const voice = await nextVoice(tx, workspaceId, agent, parsed);
      const next = {
        name: parsed.name,
        purpose: parsed.purpose || AGENT_DEFAULTS.purpose,
        provider: parsed.provider,
        model: parsed.model,
        systemPrompt: parsed.systemPrompt,
        temperature: parsed.temperature,
        maxTokens: parsed.maxTokens,
        dailyBudgetPence: parsed.dailyBudgetPence,
        maxToolCalls: parsed.maxToolCalls ?? agent.maxToolCalls,
        handoffOnFailure: parsed.handoffOnFailure ?? agent.handoffOnFailure,
      };
      if (next.provider !== agent.provider || next.model !== agent.model) {
        await assertModelChoice(
          tx,
          tenant.orgId,
          next.provider,
          next.model,
          deps.requireConnectedProvider ?? true,
        );
      }
      const live = await liveOrThrow(tx, workspaceId, agentId);
      const voiceName = voice.voiceId
        ? ((await voicesById(tx, workspaceId, [voice.voiceId as VoiceId])).get(voice.voiceId)
            ?.name ?? '')
        : '';
      const draft = readAgentSnapshot({
        kind: 'llm',
        ...next,
        replyStyle: voice.replyStyle,
        voice: voice.voiceId ? { id: voice.voiceId, name: voiceName } : null,
        voiceOverrides: voice.voiceId ? voice.voiceOverrides : {},
        contracts: live.contracts,
        knowledge: live.knowledge,
        subscribes: live.subscribes,
      });
      if (draft?.kind !== 'llm') throw new Conflict(AGENT_DRAFT_COPY.notModel);
      if (sameAgentSnapshot(live, draft)) throw new Conflict(AGENT_DRAFT_COPY.nothingToSave);
      const stored = draft as unknown as Record<string, unknown>;
      const baseVersion = existing
        ? existing.baseVersion
        : await liveAgentVersion(tx, agentId as AgentId);
      if (existing) {
        await tx
          .update(agentDrafts)
          .set({ snapshot: stored, updatedBy: userOf(tenant) })
          .where(eq(agentDrafts.agentId, agentId));
      } else {
        await tx.insert(agentDrafts).values({
          agentId,
          orgId: tenant.orgId,
          workspaceId,
          baseVersion,
          snapshot: stored,
          createdBy: userOf(tenant),
          updatedBy: userOf(tenant),
        });
      }
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.draft_saved',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agentId },
        summary: `${live.name} draft saved`,
        payload: agentDraftLedgerPayload({ baseVersion, fields: agentDraftFields(live, draft) }),
      });
      return viewOrThrow(tx, workspaceId, agentId);
    }),
  );
}

export interface PublishedAgentDraft {
  /** The version the draft became. */
  version: number;
  agent: AgentDetail;
}

/**
 * "Publish draft" (D-322): the draft's settings become the agent's next version, used from its
 * next turn, and the draft is deleted. The agent's knowledge, grants and subscriptions stay as
 * they are. A model must still be a priced chat model of a connected provider and the name must
 * still be free. Writes `agent.updated` (before and after, with the prompt when it changed, as
 * any configuration change) and `agent.draft_published`. Needs `agents:write`.
 */
export async function publishAgentDraft(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: PublishAgentDraftInput,
  deps: AgentDeps = {},
): Promise<PublishedAgentDraft> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(publishAgentDraftSchema, input, 'The draft could not be published.');
  const { tenant } = actor;
  return span('agent.draft_publish', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        await lockAgent(tx, workspaceId, agentId);
        const draft = await readAgentDraft(tx, workspaceId, agentId, { lock: true });
        assertDraftUnchanged(draft, parsed.expectedDraftUpdatedAt);
        if (!draft) throw new NotFound(AGENT_DRAFT_COPY.notFound);
        const live = await liveOrThrow(tx, workspaceId, agentId);
        const target: LlmAgentSnapshot = withLiveAccess(draft.snapshot, live);
        if (sameAgentSnapshot(live, target)) throw new Conflict(AGENT_DRAFT_COPY.sameAsLive);
        const fields = agentDraftFields(live, draft.snapshot);
        const change = await restoreSettings(
          tx,
          tenant.orgId,
          workspaceId,
          agentId,
          live,
          target,
          deps,
        );
        await tx.delete(agentDrafts).where(eq(agentDrafts.agentId, agentId));
        const recorded = await recordAgentVersion(tx, tenant, {
          workspaceId,
          agentId,
          change: 'configuration',
          note: parsed.note,
        });
        // Every difference fell away (a voice deleted since): roll back and say so.
        if (!recorded?.created) throw new Conflict(AGENT_DRAFT_COPY.sameAsLive);
        const modelChanged = live.model !== target.model;
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.updated',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${target.name} configuration published from a draft${
            modelChanged ? ` (model ${live.model} → ${target.model})` : ''
          }`,
          payload: {
            ...change,
            version: recorded.version,
            fromDraft: { baseVersion: draft.baseVersion },
          },
        });
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.draft_published',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agentId },
          summary: `${target.name} draft published as version ${recorded.version}`,
          payload: agentDraftLedgerPayload({
            baseVersion: draft.baseVersion,
            fields,
            version: recorded.version,
          }),
        });
        const agent = await loadAgentDetail(tx, workspaceId, agentId);
        if (!agent) throw new NotFound(AGENT_DRAFT_COPY.notFound);
        return { version: recorded.version, agent };
      }),
    ),
  );
}

/**
 * "Discard draft" (D-322): deletes the draft; the live configuration does not change. Writes
 * `agent.draft_discarded` (versions and the settings it would have changed). Needs `agents:write`.
 */
export async function discardAgentDraft(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
  input: DiscardAgentDraftInput,
): Promise<void> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertAgentId(agentId);
  const parsed = parseInput(discardAgentDraftSchema, input, 'The draft could not be discarded.');
  const { tenant } = actor;
  await span('agent.draft_discard', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const agent = await lockAnyAgent(tx, workspaceId, agentId, 'llm');
      const draft = await readAgentDraft(tx, workspaceId, agentId, { lock: true });
      assertDraftUnchanged(draft, parsed.expectedDraftUpdatedAt);
      if (!draft) throw new NotFound(AGENT_DRAFT_COPY.notFound);
      const live = await liveOrThrow(tx, workspaceId, agentId);
      await tx
        .delete(agentDrafts)
        .where(and(eq(agentDrafts.agentId, agentId), eq(agentDrafts.workspaceId, workspaceId)));
      await append(tx, tenant, {
        workspaceId,
        type: 'agent.draft_discarded',
        actor: tenant.actor,
        subject: { kind: 'agent', id: agentId },
        summary: `${agent.name} draft discarded`,
        payload: agentDraftLedgerPayload({
          baseVersion: draft.baseVersion,
          fields: agentDraftFields(live, draft.snapshot),
        }),
      });
    }),
  );
}

/** The agent's draft for the Configuration tab, or null. Every member reads it, as the agent. */
export async function getAgentDraft(
  reader: AgentActor,
  workspaceId: WorkspaceId,
  agentId: string,
): Promise<AgentDraftView | null> {
  assertAgentAccess(reader, workspaceId);
  assertAgentId(agentId);
  return span('agent.draft_view', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, (tx) => agentDraftView(tx, workspaceId, agentId)),
  );
}
