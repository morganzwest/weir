// Shared voices (D-230): a workspace's named reply styles that agents pick on the Configuration
// tab. Every member reads them (Agents > Voices); creating, changing and deleting need
// `agents:write` (Builder and above). Each change writes its ledger entry in the same transaction
// (golden rule 3): `voice.created` with the style, `voice.updated` with before and after, and
// `voice.deleted` with the style it had. Deleting a voice in use first gives each agent on it a
// custom copy of how it sounds now (an `agent.updated` entry each), so no agent changes how it
// replies. Every database access goes through withTenant() (golden rule 1).

import {
  agents,
  agentVoices,
  isId,
  newId,
  type TenantCtx,
  type UserId,
  type VoiceId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  applyVoice,
  Conflict,
  type CreateVoiceInput,
  createVoiceSchema,
  type DeleteVoiceInput,
  deleteVoiceSchema,
  NotFound,
  PROVIDER_IDS,
  type ProviderId,
  type ReplyStyle,
  readVoiceOverrides,
  type UpdateVoiceInput,
  updateVoiceSchema,
  ValidationFailed,
  VOICE_COPY,
  VOICE_LIMITS,
  type VoiceAgentRef,
  type VoicePreviewAgent,
  type VoicesPage,
  type VoiceView,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { type AgentActor, assertAgentAccess } from './access';
import { agentsOnVoices, lockVoice, type StoredVoice, workspaceVoices } from './voice-store';

const UNIQUE_VIOLATION = '23505';

function pgCode(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

/** Maps the name index to the copy; everything else is rethrown. */
async function nameConflicts<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (error) {
    const { code, constraint } = pgCode(error);
    if (code === UNIQUE_VIOLATION && constraint === 'agent_voices_workspace_name_unique') {
      throw new Conflict(VOICE_COPY.nameTaken, { cause: error });
    }
    throw error;
  }
}

const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

/** Untrusted IDs that are not voice IDs are simply not found. */
function assertVoiceId(voiceId: string): asserts voiceId is VoiceId {
  if (!isId('voice', voiceId)) throw new NotFound(VOICE_COPY.notFound);
}

const view = (voice: StoredVoice, used: VoiceAgentRef[]): VoiceView => ({
  id: voice.id,
  name: voice.name,
  style: voice.style,
  agents: used.map(({ id, name }) => ({ id, name })),
  createdAt: voice.createdAt,
  updatedAt: voice.updatedAt,
});

/**
 * Agents > Voices: every voice with the agents on it, and the agents a preview can be written
 * with. Every member may read it.
 */
export async function getVoicesPage(
  reader: AgentActor,
  workspaceId: WorkspaceId,
): Promise<VoicesPage> {
  assertAgentAccess(reader, workspaceId);
  return span('voice.page', { orgId: reader.tenant.orgId, workspaceId }, () =>
    withTenant(reader.tenant, async (tx) => {
      const stored = await workspaceVoices(tx, workspaceId);
      const used = await agentsOnVoices(
        tx,
        workspaceId,
        stored.map((v) => v.id),
      );
      const agentRows = await tx
        .select({
          id: agents.id,
          name: agents.name,
          provider: agents.provider,
          model: agents.model,
          status: agents.status,
        })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            isNull(agents.deletedAt),
            // Only agents with a model can write a sample (D-257).
            eq(agents.kind, 'llm'),
          ),
        )
        .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id));
      const previewAgents: VoicePreviewAgent[] = agentRows.flatMap((row) =>
        row.provider !== null &&
        row.model !== null &&
        (PROVIDER_IDS as readonly string[]).includes(row.provider)
          ? [{ ...row, provider: row.provider as ProviderId, model: row.model }]
          : [],
      );
      return {
        voices: stored.map((voice) => view(voice, used.get(voice.id) ?? [])),
        agents: previewAgents,
      };
    }),
  );
}

/** Creates a voice and writes `voice.created`. Needs `agents:write`. */
export async function createVoice(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  input: CreateVoiceInput,
): Promise<VoiceView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  const parsed = parseInput(
    createVoiceSchema,
    input,
    'The voice could not be created. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('voice.create', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        const [count] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(agentVoices)
          .where(eq(agentVoices.workspaceId, workspaceId));
        if ((count?.n ?? 0) >= VOICE_LIMITS.listMax) throw new Conflict(VOICE_COPY.tooMany);
        const id = newId('voice');
        const [row] = await tx
          .insert(agentVoices)
          .values({
            id,
            orgId: tenant.orgId,
            workspaceId,
            name: parsed.name,
            style: { ...parsed.style },
            createdBy: userOf(tenant),
          })
          .returning({ createdAt: agentVoices.createdAt, updatedAt: agentVoices.updatedAt });
        await append(tx, tenant, {
          workspaceId,
          type: 'voice.created',
          actor: tenant.actor,
          subject: { kind: 'voice', id },
          summary: `${parsed.name} voice created`,
          payload: { name: parsed.name, style: parsed.style },
        });
        const voice: StoredVoice = {
          id,
          name: parsed.name,
          style: parsed.style,
          createdAt: row?.createdAt ?? '',
          updatedAt: row?.updatedAt ?? '',
        };
        return view(voice, []);
      }),
    ),
  );
}

const sameVoice = (
  a: { name: string; style: ReplyStyle },
  b: { name: string; style: ReplyStyle },
) => a.name === b.name && JSON.stringify(a.style) === JSON.stringify(b.style);

/**
 * Saves the voice editor with the `updated_at` the edit started from. Every agent on the voice
 * replies with the change from its next turn. Writes `voice.updated` with before, after and the
 * agents it reaches; nothing changed writes nothing. Needs `agents:write`.
 */
export async function updateVoice(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  voiceId: string,
  input: UpdateVoiceInput,
): Promise<VoiceView> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertVoiceId(voiceId);
  const parsed = parseInput(
    updateVoiceSchema,
    input,
    'The voice could not be saved. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('voice.update', { orgId: tenant.orgId, workspaceId }, () =>
    nameConflicts(() =>
      withTenant(tenant, async (tx) => {
        const voice = await lockVoice(tx, workspaceId, voiceId);
        if (!voice) throw new NotFound(VOICE_COPY.notFound);
        if (Date.parse(parsed.expectedUpdatedAt) !== Date.parse(voice.updatedAt)) {
          throw new Conflict(VOICE_COPY.changed);
        }
        const used = (await agentsOnVoices(tx, workspaceId, [voiceId])).get(voiceId) ?? [];
        const next = { name: parsed.name, style: parsed.style };
        if (sameVoice(voice, next)) return view(voice, used);
        const [row] = await tx
          .update(agentVoices)
          .set({ name: next.name, style: { ...next.style } })
          .where(eq(agentVoices.id, voiceId))
          .returning({ updatedAt: agentVoices.updatedAt });
        await append(tx, tenant, {
          workspaceId,
          type: 'voice.updated',
          actor: tenant.actor,
          subject: { kind: 'voice', id: voiceId },
          summary: `${next.name} voice updated${
            used.length > 0
              ? `, used by ${used.length} ${used.length === 1 ? 'agent' : 'agents'}`
              : ''
          }`,
          payload: {
            before: { name: voice.name, style: voice.style },
            after: next,
            agents: used.map((a) => a.id),
          },
        });
        return view({ ...voice, ...next, updatedAt: row?.updatedAt ?? voice.updatedAt }, used);
      }),
    ),
  );
}

/** What a delete did (D-230). */
export interface DeletedVoice {
  id: string;
  name: string;
  /** Agents that now have their own copy of the voice. */
  agentsSwitched: VoiceAgentRef[];
}

/**
 * Deletes a voice (typed confirmation of its name). Each agent on it first gets its own copy of
 * how it sounds now (the voice with its own settings) and an `agent.updated` entry, then the voice
 * goes and `voice.deleted` records its style. Needs `agents:write`.
 */
export async function deleteVoice(
  actor: AgentActor,
  workspaceId: WorkspaceId,
  voiceId: string,
  input: DeleteVoiceInput,
): Promise<DeletedVoice> {
  assertAgentAccess(actor, workspaceId, 'agents:write');
  assertVoiceId(voiceId);
  const { confirmName } = parseInput(deleteVoiceSchema, input, 'Type the voice name to confirm.');
  const { tenant } = actor;
  return span('voice.delete', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const voice = await lockVoice(tx, workspaceId, voiceId);
      if (!voice) throw new NotFound(VOICE_COPY.notFound);
      if (confirmName.trim() !== voice.name) {
        const message = VOICE_COPY.confirmName(voice.name);
        throw new ValidationFailed(message, [{ path: 'confirmName', message }]);
      }
      const onVoice = await tx
        .select({ id: agents.id, name: agents.name, replyStyle: agents.replyStyle })
        .from(agents)
        .where(
          and(
            eq(agents.workspaceId, workspaceId),
            eq(agents.voiceId, voiceId),
            isNull(agents.deletedAt),
          ),
        )
        .orderBy(asc(sql`lower(${agents.name})`), asc(agents.id))
        .for('update');
      for (const agent of onVoice) {
        const own = readVoiceOverrides(agent.replyStyle);
        const copy = applyVoice(voice.style, own);
        await tx
          .update(agents)
          .set({ voiceId: null, replyStyle: { ...copy } })
          .where(eq(agents.id, agent.id));
        await append(tx, tenant, {
          workspaceId,
          type: 'agent.updated',
          actor: tenant.actor,
          subject: { kind: 'agent', id: agent.id },
          summary: `${agent.name} now uses its own copy of the ${voice.name} voice`,
          payload: {
            before: { voiceId, replyStyle: own },
            after: { voiceId: null, replyStyle: copy },
            reason: 'voice.deleted',
          },
        });
      }
      await tx.delete(agentVoices).where(eq(agentVoices.id, voiceId));
      const agentsSwitched = onVoice.map(({ id, name }) => ({ id, name }));
      await append(tx, tenant, {
        workspaceId,
        type: 'voice.deleted',
        actor: tenant.actor,
        subject: { kind: 'voice', id: voiceId },
        summary: `${voice.name} voice deleted${
          agentsSwitched.length > 0
            ? `; ${agentsSwitched.length} ${agentsSwitched.length === 1 ? 'agent keeps' : 'agents keep'} a copy`
            : ''
        }`,
        payload: {
          before: { name: voice.name, style: voice.style },
          agentsSwitched: agentsSwitched.map((a) => a.id),
        },
      });
      return { id: voiceId, name: voice.name, agentsSwitched };
    }),
  );
}
