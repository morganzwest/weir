// Which conversations an agent answers (D-355) against the real migrations and roles: saving the
// inboxes, taking turns and priority writes one `agent.updated` and no agent version, a save that
// changes nothing writes nothing, a stale save is refused, members who cannot write agents are
// refused, and another tenant sees nothing.

import { randomBytes } from 'node:crypto';
import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  orgDataKeyStore,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { Conflict, Forbidden, NotFound, signUpSchema, ValidationFailed } from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import type { AgentActor } from './access';
import { getAgentConversations, setAgentConversations } from './conversations';
import { createAgent } from './manage';

const { agentVersions, ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;

let counter = 0;
async function connected(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@conversations.example`,
      password: 'correct horse battery staple',
      organisationName: `Conversations ${counter}`,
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
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  },
  role,
});

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('agent conversations (D-355)', () => {
  it('saves inboxes and taking turns, on the ledger and without a new version', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const desk = await createAgent(owner, ws, {
      name: 'Front desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });
    const night = await createAgent(owner, ws, {
      name: 'Night desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });

    const before = await getAgentConversations(owner, ws, desk.id);
    expect(before).toMatchObject({ inboxKeys: [], takesTurns: false, turnPriority: 100 });
    const versionsBefore = await withTenant(owner.tenant, (tx) =>
      tx
        .select()
        .from(agentVersions)
        .where(eq(agentVersions.agentId, desk.id as AgentId)),
    );

    const saved = await setAgentConversations(owner, ws, desk.id, {
      expectedUpdatedAt: before?.updatedAt ?? '',
      inboxKeys: ['hubspot:1:20', 'hubspot:1:10'],
      takesTurns: true,
      turnPriority: 10,
    });
    expect(saved).toMatchObject({
      inboxKeys: ['hubspot:1:10', 'hubspot:1:20'],
      takesTurns: true,
      turnPriority: 10,
      takingTurns: [],
    });

    // The other agent sees this one in turn once it takes turns too.
    const nightView = await getAgentConversations(owner, ws, night.id);
    expect(nightView?.takingTurns).toEqual([
      {
        id: desk.id,
        name: 'Front desk',
        turnPriority: 10,
        inboxKeys: ['hubspot:1:10', 'hubspot:1:20'],
      },
    ]);

    // Nothing changed: nothing written.
    const again = await setAgentConversations(owner, ws, desk.id, {
      expectedUpdatedAt: saved.updatedAt,
      inboxKeys: ['hubspot:1:10', 'hubspot:1:20'],
      takesTurns: true,
      turnPriority: 10,
    });
    expect(again.updatedAt).toBe(saved.updatedAt);

    const entries = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ type: ledgerEntries.type, payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.workspaceId, ws)),
    );
    const updates = entries.filter(
      (e) => e.type === 'agent.updated' && 'conversations' in (e.payload as object),
    );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload).toEqual({
      conversations: {
        before: { inboxKeys: [], takesTurns: false, turnPriority: 100 },
        after: { inboxKeys: ['hubspot:1:10', 'hubspot:1:20'], takesTurns: true, turnPriority: 10 },
      },
    });
    const versionsAfter = await withTenant(owner.tenant, (tx) =>
      tx
        .select()
        .from(agentVersions)
        .where(eq(agentVersions.agentId, desk.id as AgentId)),
    );
    expect(versionsAfter).toHaveLength(versionsBefore.length);
  });

  it('refuses stale saves, bad values, members who cannot write and other tenants', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const desk = await createAgent(owner, ws, {
      name: 'Front desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });
    const input = {
      expectedUpdatedAt: desk.updatedAt,
      inboxKeys: [],
      takesTurns: true,
      turnPriority: 1,
    };
    await expect(
      setAgentConversations(owner, ws, desk.id, {
        ...input,
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      }),
    ).rejects.toBeInstanceOf(Conflict);
    await expect(
      setAgentConversations(owner, ws, desk.id, { ...input, turnPriority: 1000 }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      setAgentConversations(actorOf(created, 'approver'), ws, desk.id, input),
    ).rejects.toBeInstanceOf(Forbidden);

    const other = await connected();
    await expect(
      getAgentConversations(actorOf(other), other.workspaceId, desk.id),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      setAgentConversations(actorOf(other), other.workspaceId, desk.id, input),
    ).rejects.toBeInstanceOf(NotFound);
  });
});
