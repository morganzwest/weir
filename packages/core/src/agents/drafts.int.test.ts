// Draft agent versions against the real migrations and roles (D-322): a draft leaves the agent and
// its versions alone, one draft per agent with optimistic concurrency, publish as the next version
// (agent.updated and agent.draft_published), discard, ledger payloads without prompt text, the
// Agent page's draft, role checks and tenant isolation.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  orgDataKeyStore,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  AGENT_DRAFT_COPY,
  type AgentDetail,
  Forbidden,
  NotFound,
  signUpSchema,
} from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import type { AgentActor } from './access';
import { discardAgentDraft, getAgentDraft, publishAgentDraft, saveAgentDraft } from './drafts';
import { getAgentHistory } from './history';
import { createAgent, updateAgent } from './manage';
import { getAgent, getAgentPage } from './query';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';
const SECRET_PROMPT = 'You are Front desk. Never mention the staff code 4471.';

let counter = 0;
async function connected(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@drafts.example`,
      password: 'correct horse battery staple',
      organisationName: `Drafts ${counter}`,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  await connectProvider(
    actorOf(result),
    { provider: 'anthropic', apiKey: 'test-key-anthropic-0123456789abcdef', routing: 'eu' },
    { vault, keyTesters: providers.adapters },
  );
  return result;
}

const actorOf = (created: SignUpCreated, role = 'owner'): AgentActor => ({
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: ACTOR_LABEL },
  },
  role,
});

const formOf = (agent: AgentDetail) => ({
  name: agent.name,
  purpose: agent.purpose,
  provider: agent.provider,
  model: agent.model,
  systemPrompt: agent.systemPrompt,
  temperature: agent.temperature,
  maxTokens: agent.maxTokens,
  dailyBudgetPence: agent.dailyBudgetPence,
});

async function ledgerOf(created: SignUpCreated, agentId: string) {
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
  return rows.filter((r) => r.subject.id === agentId);
}

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('agent drafts (D-322)', () => {
  it('saves a draft without changing the agent, then publishes it as the next version', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const agent = await createAgent(owner, ws, {
      name: 'Front desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });

    const draft = await saveAgentDraft(owner, ws, agent.id, {
      ...formOf(agent),
      systemPrompt: SECRET_PROMPT,
      temperature: 0.7,
      maxToolCalls: 5,
      expectedDraftUpdatedAt: null,
    });
    expect(draft).toMatchObject({ baseVersion: 1, liveVersion: 1, nextVersion: 2 });
    expect(draft.updatedBy).toBe(ACTOR_LABEL);
    expect(draft.settings).toMatchObject({ systemPrompt: SECRET_PROMPT, temperature: 0.7 });
    expect(draft.changes.map((c) => c.key)).toEqual([
      'systemPrompt',
      'temperature',
      'maxToolCalls',
    ]);

    // Live is untouched: same prompt, same version, the agent row unchanged.
    const live = await getAgent(owner, ws, agent.id);
    expect(live.systemPrompt).toBe(agent.systemPrompt);
    expect(live.updatedAt).toBe(agent.updatedAt);
    expect((await getAgentHistory(owner, ws, agent.id)).current).toBe(1);
    expect((await getAgentPage(actorOf(created, 'viewer'), ws, agent.id)).draft).toMatchObject({
      nextVersion: 2,
    });

    // One draft per agent: a second "Save as draft" from nothing is refused; an edit needs the
    // draft it started from.
    await expect(
      saveAgentDraft(owner, ws, agent.id, { ...formOf(agent), expectedDraftUpdatedAt: null }),
    ).rejects.toThrow(AGENT_DRAFT_COPY.exists);
    await expect(
      saveAgentDraft(owner, ws, agent.id, {
        ...formOf(agent),
        temperature: 0.9,
        expectedDraftUpdatedAt: '2020-01-01T00:00:00.000Z',
      }),
    ).rejects.toThrow(AGENT_DRAFT_COPY.changed);
    const edited = await saveAgentDraft(owner, ws, agent.id, {
      ...formOf(agent),
      systemPrompt: SECRET_PROMPT,
      temperature: 0.8,
      maxToolCalls: 5,
      expectedDraftUpdatedAt: draft.updatedAt,
    });
    expect(edited.settings.temperature).toBe(0.8);

    // A live save meanwhile becomes version 2; the draft would now be version 3.
    await updateAgent(owner, ws, agent.id, {
      ...formOf(live),
      expectedUpdatedAt: live.updatedAt,
      maxTokens: 3000,
    });
    const moved = await getAgentDraft(owner, ws, agent.id);
    expect(moved).toMatchObject({ baseVersion: 1, liveVersion: 2, nextVersion: 3 });

    const published = await publishAgentDraft(owner, ws, agent.id, {
      expectedDraftUpdatedAt: edited.updatedAt,
      note: 'Shadowed 30 tickets first',
    });
    expect(published.version).toBe(3);
    expect(published.agent).toMatchObject({
      systemPrompt: SECRET_PROMPT,
      temperature: 0.8,
      maxToolCalls: 5,
      // The draft's settings win, including those live changed since it started.
      maxTokens: agent.maxTokens,
    });
    expect(await getAgentDraft(owner, ws, agent.id)).toBeNull();
    const history = await getAgentHistory(owner, ws, agent.id);
    expect(history.versions[0]).toMatchObject({
      version: 3,
      change: 'configuration',
      note: 'Shadowed 30 tickets first',
    });

    const entries = await ledgerOf(created, agent.id);
    const types = entries.map((e) => e.type);
    expect(types).toEqual([
      'agent.created',
      'agent.draft_saved',
      'agent.draft_saved',
      'agent.updated',
      'agent.updated',
      'agent.draft_published',
    ]);
    const saved = entries.filter((e) => e.type.startsWith('agent.draft_'));
    for (const entry of saved) {
      expect(JSON.stringify(entry.payload)).not.toContain('4471');
      expect(entry.summary).not.toContain('4471');
    }
    expect(saved[0]?.payload).toEqual({
      baseVersion: 1,
      fields: ['systemPrompt', 'temperature', 'maxToolCalls'],
    });
    expect(saved[2]?.payload).toMatchObject({ baseVersion: 1, version: 3 });
    expect(entries[4]?.payload).toMatchObject({ version: 3, fromDraft: { baseVersion: 1 } });
    expect((await verify(owner.tenant, ws, { record: false })).ok).toBe(true);
  });

  it('discards a draft, refuses one equal to live and needs agents:write', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const agent = await createAgent(owner, ws, {
      name: 'Night desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });
    await expect(
      saveAgentDraft(owner, ws, agent.id, { ...formOf(agent), expectedDraftUpdatedAt: null }),
    ).rejects.toThrow(AGENT_DRAFT_COPY.nothingToSave);
    await expect(
      saveAgentDraft(actorOf(created, 'viewer'), ws, agent.id, {
        ...formOf(agent),
        temperature: 0.9,
        expectedDraftUpdatedAt: null,
      }),
    ).rejects.toBeInstanceOf(Forbidden);

    const draft = await saveAgentDraft(owner, ws, agent.id, {
      ...formOf(agent),
      temperature: 0.9,
      expectedDraftUpdatedAt: null,
    });
    await expect(
      discardAgentDraft(actorOf(created, 'viewer'), ws, agent.id, {
        expectedDraftUpdatedAt: draft.updatedAt,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
    await discardAgentDraft(owner, ws, agent.id, { expectedDraftUpdatedAt: draft.updatedAt });
    expect(await getAgentDraft(owner, ws, agent.id)).toBeNull();
    expect((await getAgent(owner, ws, agent.id)).temperature).toBe(agent.temperature);
    await expect(
      publishAgentDraft(owner, ws, agent.id, { expectedDraftUpdatedAt: draft.updatedAt }),
    ).rejects.toBeInstanceOf(NotFound);
    const discarded = (await ledgerOf(created, agent.id)).at(-1);
    expect(discarded).toMatchObject({
      type: 'agent.draft_discarded',
      payload: { baseVersion: 1, fields: ['temperature'] },
    });
  });

  it('keeps drafts inside their tenant', async () => {
    const a = await connected();
    const b = await connected();
    const agent = await createAgent(actorOf(a), a.workspaceId, {
      name: 'Front desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });
    await saveAgentDraft(actorOf(a), a.workspaceId, agent.id, {
      ...formOf(agent),
      temperature: 0.9,
      expectedDraftUpdatedAt: null,
    });
    // Another tenant cannot read it, even by naming its own workspace with the other agent's ID.
    await expect(getAgentDraft(actorOf(b), b.workspaceId, agent.id)).resolves.toBeNull();
    await expect(
      saveAgentDraft(actorOf(b), b.workspaceId, agent.id, {
        ...formOf(agent),
        temperature: 0.1,
        expectedDraftUpdatedAt: null,
      }),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      discardAgentDraft(actorOf(b), b.workspaceId, agent.id, {
        expectedDraftUpdatedAt: '2026-12-09T10:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(getAgentDraft(actorOf(a), a.workspaceId, agent.id)).resolves.not.toBeNull();
  });
});
