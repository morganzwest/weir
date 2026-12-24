// Shared voices and "How this sounds" against the real migrations and roles (D-230, D-231, D-232;
// SPEC FR-40, FR-42, FR-45, FR-47, SEC-01): voices created, changed and deleted with their ledger
// entries, agents on a voice with their own settings, a voice change reaching its agents, deleting
// a voice in use, role checks, and previews that count against the agent's spend, refuse once
// the budget is spent, mask PII and publish no event.

import { randomBytes } from 'node:crypto';
import {
  type AgentId,
  agentSpendToday,
  closeDatabase,
  configureDatabase,
  orgDataKeyStore,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  Conflict,
  DEFAULT_REPLY_STYLE,
  Forbidden,
  NotFound,
  PREVIEW_COPY,
  PREVIEW_SAMPLE_MESSAGE,
  ProviderError,
  type ReplyStyle,
  signUpSchema,
  ValidationFailed,
  VOICE_COPY,
} from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import type { AgentActor } from './access';
import { createAgent, deleteAgent, updateAgent } from './manage';
import { getAgent, getAgentPage } from './query';
import { type PreviewChatAdapter, previewReplyStyle, type ReplyPreviewDeps } from './voice-preview';
import { createVoice, deleteVoice, getVoicesPage, updateVoice } from './voices';

const { ledgerEntries, events } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const LABEL = 'Morgan West';

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: LABEL,
      email: `owner${counter}@voices.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): AgentActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: LABEL },
    },
    role,
  };
}

async function ledgerOf(created: SignUpCreated, subjectId: string) {
  const rows = await withTenant(actorOf(created).tenant, (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        subject: ledgerEntries.subject,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, created.workspaceId))
      .orderBy(ledgerEntries.seq),
  );
  return rows.filter((r) => r.subject.id === subjectId);
}

let pg: TestPostgres;
let acme: SignUpCreated;
let other: SignUpCreated;
let names = 0;
const uniqueName = (base: string) => {
  names += 1;
  return `${base} ${names}`;
};

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  acme = await signUp('Acme Stays');
  other = await signUp('Other Stays');
  await connectProvider(
    actorOf(acme),
    { provider: 'anthropic', apiKey: 'test-key-anthropic-0123456789abcdef', routing: 'eu' },
    { vault, keyTesters: providers.adapters },
  );
}, 600_000);

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function newAgent(created: SignUpCreated, base = 'Concierge') {
  return createAgent(actorOf(created), created.workspaceId, {
    name: uniqueName(base),
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
  });
}

type Agent = Awaited<ReturnType<typeof newAgent>>;
const configOf = (agent: Agent) => ({
  expectedUpdatedAt: agent.updatedAt,
  name: agent.name,
  purpose: agent.purpose,
  provider: agent.provider,
  model: agent.model,
  systemPrompt: agent.systemPrompt,
  temperature: agent.temperature,
  maxTokens: agent.maxTokens,
  dailyBudgetPence: agent.dailyBudgetPence,
});

const WARM: ReplyStyle = {
  ...DEFAULT_REPLY_STYLE,
  tone: 'warm',
  signOff: 'The Arvel team',
  language: 'da',
  wordsToAvoid: ['unfortunately'],
  examples: ['Hej! We look forward to having you.'],
};

describe('voices (D-230)', () => {
  it('creates, changes and deletes a voice with before and after on the ledger', async () => {
    const owner = actorOf(acme);
    const voice = await createVoice(owner, acme.workspaceId, {
      name: uniqueName('House voice'),
      style: WARM,
    });
    expect(voice).toMatchObject({ style: WARM, agents: [] });
    const page = await getVoicesPage(actorOf(acme, 'viewer'), acme.workspaceId);
    expect(page.voices.map((v) => v.id)).toContain(voice.id);

    const changed = await updateVoice(owner, acme.workspaceId, voice.id, {
      expectedUpdatedAt: voice.updatedAt,
      name: voice.name,
      style: { ...WARM, emoji: 'sparingly' },
    });
    expect(changed.style.emoji).toBe('sparingly');
    // A save from a stale editor is refused.
    await expect(
      updateVoice(owner, acme.workspaceId, voice.id, {
        expectedUpdatedAt: voice.updatedAt,
        name: voice.name,
        style: WARM,
      }),
    ).rejects.toThrow(VOICE_COPY.changed);

    await expect(
      deleteVoice(owner, acme.workspaceId, voice.id, { confirmName: 'something else' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    const deleted = await deleteVoice(owner, acme.workspaceId, voice.id, {
      confirmName: voice.name,
    });
    expect(deleted.agentsSwitched).toEqual([]);

    expect(await ledgerOf(acme, voice.id)).toMatchObject([
      { type: 'voice.created', payload: { name: voice.name, style: WARM } },
      {
        type: 'voice.updated',
        payload: {
          before: { style: { emoji: 'never' } },
          after: { style: { emoji: 'sparingly' } },
        },
      },
      { type: 'voice.deleted', payload: { before: { name: voice.name } } },
    ]);
    const check = await verify(owner.tenant, acme.workspaceId, { record: false });
    expect(check.ok).toBe(true);
  });

  it('refuses a taken name, and lets Builders but not Viewers change voices', async () => {
    const name = uniqueName('Formal');
    await createVoice(actorOf(acme, 'builder'), acme.workspaceId, {
      name,
      style: DEFAULT_REPLY_STYLE,
    });
    await expect(
      createVoice(actorOf(acme), acme.workspaceId, {
        name: name.toUpperCase(),
        style: DEFAULT_REPLY_STYLE,
      }),
    ).rejects.toThrow(VOICE_COPY.nameTaken);
    await expect(
      createVoice(actorOf(acme, 'viewer'), acme.workspaceId, {
        name: uniqueName('Viewer'),
        style: DEFAULT_REPLY_STYLE,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('gives agents on a voice its style with their own settings, and a change reaches them', async () => {
    const owner = actorOf(acme);
    const voice = await createVoice(owner, acme.workspaceId, {
      name: uniqueName('Shared'),
      style: WARM,
    });
    const agent = await newAgent(acme);
    const onVoice = await updateAgent(owner, acme.workspaceId, agent.id, {
      ...configOf(agent),
      voiceId: voice.id,
      // Only the length differs from the voice; the tone repeats it and is not kept.
      voiceOverrides: { length: 'short', tone: 'warm' },
    });
    expect(onVoice.voice).toEqual({ id: voice.id, name: voice.name });
    expect(onVoice.voiceOverrides).toEqual({ length: 'short' });
    expect(onVoice.replyStyle).toEqual({ ...WARM, length: 'short' });
    expect((await ledgerOf(acme, agent.id)).at(-1)).toMatchObject({
      type: 'agent.updated',
      payload: {
        before: { voiceId: null, replyStyle: DEFAULT_REPLY_STYLE },
        after: { voiceId: voice.id, replyStyle: { length: 'short' } },
      },
    });

    // The voice changes: the agent replies with the change, keeping its own length.
    await updateVoice(owner, acme.workspaceId, voice.id, {
      expectedUpdatedAt: voice.updatedAt,
      name: voice.name,
      style: { ...WARM, tone: 'formal', length: 'detailed' },
    });
    const reached = await getAgent(owner, acme.workspaceId, agent.id);
    expect(reached.replyStyle).toMatchObject({ tone: 'formal', length: 'short', language: 'da' });
    const page = await getVoicesPage(owner, acme.workspaceId);
    expect(page.voices.find((v) => v.id === voice.id)?.agents).toEqual([
      { id: agent.id, name: agent.name },
    ]);
    const agentPage = await getAgentPage(owner, acme.workspaceId, agent.id);
    expect(agentPage.voices.map((v) => v.id)).toContain(voice.id);

    // A save that leaves the voice out keeps it and the agent's own settings.
    const kept = await updateAgent(owner, acme.workspaceId, agent.id, {
      ...configOf(reached),
      temperature: 0.4,
    });
    expect(kept.voice?.id).toBe(voice.id);
    expect(kept.voiceOverrides).toEqual({ length: 'short' });

    // Back to Custom: the agent keeps how it sounds as its own style.
    const custom = await updateAgent(owner, acme.workspaceId, agent.id, {
      ...configOf(kept),
      voiceId: null,
    });
    expect(custom.voice).toBeNull();
    expect(custom.replyStyle).toEqual(kept.replyStyle);
  });

  it('refuses a voice that is not in the workspace', async () => {
    const agent = await newAgent(acme);
    const foreign = await createVoice(actorOf(other), other.workspaceId, {
      name: uniqueName('Foreign'),
      style: DEFAULT_REPLY_STYLE,
    });
    for (const voiceId of [foreign.id, 'voice_not-an-id']) {
      await expect(
        updateAgent(actorOf(acme), acme.workspaceId, agent.id, { ...configOf(agent), voiceId }),
      ).rejects.toMatchObject({ issues: [{ path: 'voiceId', message: VOICE_COPY.unknown }] });
    }
    await expect(
      updateVoice(actorOf(acme), acme.workspaceId, foreign.id, {
        expectedUpdatedAt: foreign.updatedAt,
        name: 'Taken over',
        style: DEFAULT_REPLY_STYLE,
      }),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      deleteVoice(actorOf(acme), acme.workspaceId, foreign.id, { confirmName: foreign.name }),
    ).rejects.toBeInstanceOf(NotFound);
  });

  it('deleting a voice in use gives each agent its own copy of how it sounds', async () => {
    const owner = actorOf(acme);
    const voice = await createVoice(owner, acme.workspaceId, {
      name: uniqueName('Retiring'),
      style: WARM,
    });
    const first = await newAgent(acme, 'Ada');
    const second = await newAgent(acme, 'Bo');
    const a = await updateAgent(owner, acme.workspaceId, first.id, {
      ...configOf(first),
      voiceId: voice.id,
      voiceOverrides: { length: 'detailed' },
    });
    await updateAgent(owner, acme.workspaceId, second.id, {
      ...configOf(second),
      voiceId: voice.id,
    });
    const deleted = await deleteVoice(owner, acme.workspaceId, voice.id, {
      confirmName: voice.name,
    });
    expect(deleted.agentsSwitched.map((x) => x.id).sort()).toEqual([first.id, second.id].sort());
    const after = await getAgent(owner, acme.workspaceId, first.id);
    expect(after.voice).toBeNull();
    expect(after.replyStyle).toEqual(a.replyStyle);
    expect((await ledgerOf(acme, first.id)).at(-1)).toMatchObject({
      type: 'agent.updated',
      payload: {
        before: { voiceId: voice.id, replyStyle: { length: 'detailed' } },
        after: { voiceId: null, replyStyle: a.replyStyle },
      },
    });
    expect((await ledgerOf(acme, voice.id)).at(-1)).toMatchObject({
      type: 'voice.deleted',
      payload: { agentsSwitched: expect.arrayContaining([first.id, second.id]) },
    });
  });

  it('a deleted agent lets go of its voice, so the voice can still be deleted', async () => {
    const owner = actorOf(acme);
    const voice = await createVoice(owner, acme.workspaceId, {
      name: uniqueName('Short lived'),
      style: WARM,
    });
    const agent = await newAgent(acme);
    await updateAgent(owner, acme.workspaceId, agent.id, { ...configOf(agent), voiceId: voice.id });
    await deleteAgent(owner, acme.workspaceId, agent.id, { confirmName: agent.name });
    const deleted = await deleteVoice(owner, acme.workspaceId, voice.id, {
      confirmName: voice.name,
    });
    expect(deleted.agentsSwitched).toEqual([]);
  });
});

describe('How this sounds (D-232)', () => {
  const requests: Parameters<PreviewChatAdapter['complete']>[0][] = [];
  let reply: () => Promise<Awaited<ReturnType<PreviewChatAdapter['complete']>>> = async () => ({
    text: 'Hej! Of course, I will check with the team and come back to you.',
    usage: { in: 300, out: 40 },
    costMicroPence: 2_500_000,
  });
  const deps: ReplyPreviewDeps = {
    vault,
    fakeProviders: false,
    adapters: () => ({
      async complete(request) {
        requests.push(request);
        return reply();
      },
    }),
  };

  const eventCount = (created: SignUpCreated) =>
    withTenant(actorOf(created).tenant, async (tx) => (await tx.select().from(events)).length);

  it('writes a sample reply with the unsaved style, counts its usage and publishes nothing', async () => {
    const owner = actorOf(acme);
    const agent = await newAgent(acme);
    const before = await eventCount(acme);
    const preview = await previewReplyStyle(
      owner,
      acme.workspaceId,
      agent.id,
      {
        style: { ...WARM, format: 'email' },
        message: `${PREVIEW_SAMPLE_MESSAGE} Write to maya@example.com.`,
      },
      deps,
    );
    expect(preview).toMatchObject({
      text: 'Hej! Of course, I will check with the team and come back to you.',
      writtenAs: 'email',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      tokens: 340,
      costMicroPence: 2_500_000,
    });
    const request = requests.at(-1);
    expect(request?.system).toContain('in Danish, whatever language the guest writes in');
    expect(request?.system).toContain('"unfortunately"');
    expect(request?.system).toContain('This conversation is by email.');
    // The workspace masks PII (FR-45): the address never reaches the provider.
    expect(JSON.stringify(request?.messages)).not.toContain('maya@example.com');
    expect(request?.maxTokens).toBeLessThanOrEqual(1024);

    expect(await eventCount(acme)).toBe(before);
    const spend = await withTenant(owner.tenant, (tx) =>
      agentSpendToday(tx, {
        orgId: acme.orgId,
        workspaceId: acme.workspaceId,
        agentIds: [agent.id as AgentId],
        now: new Date(),
      }),
    );
    expect(spend.get(agent.id as AgentId)?.spentMicroPence).toBe(2_500_000);
  });

  it('refuses once the daily budget is spent, and refuses Viewers', async () => {
    const owner = actorOf(acme);
    const agent = await newAgent(acme);
    const small = await updateAgent(owner, acme.workspaceId, agent.id, {
      ...configOf(agent),
      dailyBudgetPence: 100,
    });
    const input = { style: DEFAULT_REPLY_STYLE, message: PREVIEW_SAMPLE_MESSAGE };
    // £1.50 spent: over a £1 budget.
    reply = async () => ({
      text: 'Hello.',
      usage: { in: 10, out: 10 },
      costMicroPence: 150_000_000,
    });
    await previewReplyStyle(owner, acme.workspaceId, small.id, input, deps);
    await expect(previewReplyStyle(owner, acme.workspaceId, small.id, input, deps)).rejects.toThrow(
      PREVIEW_COPY.budgetSpent,
    );
    await expect(
      previewReplyStyle(owner, acme.workspaceId, small.id, input, deps),
    ).rejects.toBeInstanceOf(Conflict);
    await expect(
      previewReplyStyle(actorOf(acme, 'viewer'), acme.workspaceId, small.id, input, deps),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('passes provider errors on, and refuses another tenant’s agent', async () => {
    const owner = actorOf(acme);
    const agent = await newAgent(acme);
    const input = { style: DEFAULT_REPLY_STYLE, message: PREVIEW_SAMPLE_MESSAGE };
    reply = async () => {
      throw new ProviderError('Anthropic is not answering.');
    };
    await expect(
      previewReplyStyle(owner, acme.workspaceId, agent.id, input, deps),
    ).rejects.toBeInstanceOf(ProviderError);
    await expect(
      previewReplyStyle(actorOf(other), other.workspaceId, agent.id, input, deps),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      previewReplyStyle(owner, acme.workspaceId, agent.id, { ...input, message: '  ' }, deps),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });
});
