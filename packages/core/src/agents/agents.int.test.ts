// Agents service and read model against the real migrations and roles (BUILD_PLAN T3.5; SPEC
// FR-32, FR-40, FR-42, FR-47, FR-121, SEC-01; D-12, D-25, D-95, D-117, D-120): create with the
// model rules, configuration saves with before and after on the ledger, the access set with the
// high-risk confirmation and its effect at the gateway, pause and activate, delete with the flows
// that use the agent, disconnecting a provider, the seed, role checks and tenant isolation.

import { randomBytes } from 'node:crypto';
import {
  type AgentId,
  agentTurns,
  closeDatabase,
  configureDatabase,
  type EventId,
  newId,
  orgDataKeyStore,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { noRouting, type PublishInput, publish } from '@weir/gateway';
import { verify } from '@weir/ledger';
import {
  AGENT_COPY,
  blankFlowDraft,
  Conflict,
  DEFAULT_REPLY_STYLE,
  Forbidden,
  NotFound,
  signUpSchema,
} from '@weir/schemas';
import {
  createFakeClock,
  scriptedProviders,
  startPostgres,
  type TestPostgres,
} from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContract, deprecateContract } from '../contracts/manage';
import { getContractPage } from '../contracts/page';
import { SAMPLE_CONTRACTS, seedSampleContracts } from '../contracts/sample-contracts';
import { createFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider, disconnectProvider, listModelProviders } from '../providers/manage';
import type { AgentActor } from './access';
import type { AgentKnowledgeCatalog } from './knowledge';
import {
  activateAgent,
  createAgent,
  deleteAgent,
  pauseAgent,
  promptHash,
  setAgentAccess,
  updateAgent,
} from './manage';
import { pricedChatModels } from './models';
import { getAgent, getAgentActivity, getAgentPage, listAgentRows, listAgents } from './query';
import { SAMPLE_AGENTS, seedSampleAgents } from './sample-agents';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';
const clock = createFakeClock('2026-12-05T10:00:00.000Z');

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@agents.example`,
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
      actor: { kind: 'human', id: created.userId, label: ACTOR_LABEL },
    },
    role,
  };
}

async function connect(created: SignUpCreated, provider: 'anthropic' | 'openai' | 'google') {
  await connectProvider(
    actorOf(created),
    { provider, apiKey: `test-key-${provider}-0123456789abcdef`, routing: 'eu' },
    { vault, keyTesters: providers.adapters },
  );
}

async function ledgerOf(created: SignUpCreated, agentId?: string) {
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
  return agentId ? rows.filter((r) => r.subject.id === agentId) : rows;
}

let nameCounter = 0;
const uniqueName = (base: string) => {
  nameCounter += 1;
  return `${base} ${nameCounter}`;
};

function agentCall(created: SignUpCreated, agentId: string, name: string): PublishInput {
  return {
    workspaceId: created.workspaceId,
    name,
    data: { reservationId: 'AA-24811' },
    source: { kind: 'agent', id: agentId, label: 'Guest Experience' },
    principal: {
      kind: 'internal',
      service: 'agent',
      id: agentId,
      workspaceId: created.workspaceId,
    },
    idempotencyBasis: { kind: 'agent', triggerEventId: newId('evt'), contractName: name },
  };
}

const refundInput = (name: string) => ({
  name,
  title: 'Request a refund',
  risk: 'high' as const,
  approvalPolicy: 'Always, by Finance',
  fields: [{ name: 'reservationId', type: 'string' as const, required: true }],
});

describe('agents service (T3.5)', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Arvel Apartments');
    bravo = await signUp('Bravo Stays');
    await connect(acme, 'anthropic');
    await connect(acme, 'openai');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('models', () => {
    it('offers only priced chat models, grouped by provider, with the connection state', async () => {
      const models = await pricedChatModels();
      expect(models.get('anthropic')).toEqual([
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
        'claude-opus-5-5',
      ]);
      expect(models.get('openai')).not.toContain('text-embedding-3-small');
      const created = await createAgent(actorOf(acme), acme.workspaceId, {
        name: uniqueName('Model check'),
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
      });
      const page = await getAgentPage(actorOf(acme, 'viewer'), acme.workspaceId, created.id);
      expect(page.models.map((g) => [g.provider, g.connected])).toEqual([
        ['anthropic', true],
        ['openai', true],
        ['google', false],
        ['mistral', false],
        ['azure', false],
      ]);
    });
  });

  describe('create', () => {
    it('creates an active agent with the New agent defaults and writes agent.created', async () => {
      const owner = actorOf(acme);
      const name = uniqueName('Housekeeping Coordinator');
      const agent = await createAgent(owner, acme.workspaceId, {
        name,
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        purpose: '',
        subscribes: ['guest.message.received'],
      });
      expect(agent).toMatchObject({
        name,
        status: 'active',
        temperature: 0.3,
        maxTokens: 2000,
        dailyBudgetPence: 1000,
        purpose: 'No purpose written yet.',
        systemPrompt: `You are ${name}. No purpose written yet.`,
        subscribes: ['guest.message.received'],
        contracts: [],
      });
      const [entry] = await ledgerOf(acme, agent.id);
      expect(entry).toMatchObject({
        type: 'agent.created',
        summary: `${name} created on claude-sonnet-5-5`,
        subject: { kind: 'agent', id: agent.id },
        payload: {
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          promptHash: promptHash(agent.systemPrompt),
          subscribes: ['guest.message.received'],
        },
      });
      // D-95: the summary never names the person.
      expect(entry?.summary).not.toContain(ACTOR_LABEL);
    });

    it('refuses an unpriced model, a disconnected provider and a taken name', async () => {
      const owner = actorOf(acme);
      await expect(
        createAgent(owner, acme.workspaceId, {
          name: uniqueName('Unpriced'),
          provider: 'anthropic',
          model: 'claude-made-up',
        }),
      ).rejects.toThrow(AGENT_COPY.modelMissing);
      await expect(
        createAgent(owner, acme.workspaceId, {
          name: uniqueName('No key'),
          provider: 'google',
          model: 'gemini-2.5-pro',
        }),
      ).rejects.toThrow(AGENT_COPY.providerDisconnected('Google Gemini'));
      const name = uniqueName('Twin');
      await createAgent(owner, acme.workspaceId, { name, provider: 'openai', model: 'gpt-5' });
      await expect(
        createAgent(owner, acme.workspaceId, {
          name: name.toUpperCase(),
          provider: 'openai',
          model: 'gpt-5',
        }),
      ).rejects.toThrow(new Conflict(AGENT_COPY.nameTaken));
    });

    it('needs agents:write and confirmation for a high-risk contract', async () => {
      await expect(
        createAgent(actorOf(acme, 'viewer'), acme.workspaceId, {
          name: uniqueName('Viewer made'),
          provider: 'openai',
          model: 'gpt-5',
        }),
      ).rejects.toBeInstanceOf(Forbidden);
      const refund = await createContract(
        actorOf(acme),
        acme.workspaceId,
        refundInput('billing.refund.create_test'),
      );
      const input = {
        name: uniqueName('Refunds'),
        provider: 'openai' as const,
        model: 'gpt-5',
        contractIds: [refund.id],
      };
      await expect(createAgent(actorOf(acme, 'builder'), acme.workspaceId, input)).rejects.toThrow(
        AGENT_COPY.confirmHighRisk,
      );
      const agent = await createAgent(actorOf(acme, 'builder'), acme.workspaceId, {
        ...input,
        confirmHighRisk: true,
      });
      expect(agent.contracts).toEqual([{ id: refund.id, name: refund.name }]);
    });
  });

  describe('configuration', () => {
    it('saves how the agent replies and records it, and keeps it when a save leaves it out (D-222)', async () => {
      const owner = actorOf(acme);
      const agent = await createAgent(owner, acme.workspaceId, {
        name: uniqueName('Stylist'),
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
      });
      expect(agent.replyStyle).toEqual(DEFAULT_REPLY_STYLE);
      const config = {
        name: agent.name,
        purpose: agent.purpose,
        provider: agent.provider,
        model: agent.model,
        systemPrompt: agent.systemPrompt,
        temperature: agent.temperature,
        maxTokens: agent.maxTokens,
        dailyBudgetPence: agent.dailyBudgetPence,
      };
      const style = {
        ...DEFAULT_REPLY_STYLE,
        tone: 'formal' as const,
        length: 'short' as const,
        format: 'channel' as const,
        signOff: 'The Arvel team',
        instructions: 'Offer a taxi.',
      };
      const updated = await updateAgent(owner, acme.workspaceId, agent.id, {
        expectedUpdatedAt: agent.updatedAt,
        ...config,
        replyStyle: style,
      });
      expect(updated.replyStyle).toEqual(style);
      expect((await ledgerOf(acme, agent.id)).at(-1)).toMatchObject({
        type: 'agent.updated',
        payload: { before: { replyStyle: DEFAULT_REPLY_STYLE }, after: { replyStyle: style } },
      });
      const kept = await updateAgent(owner, acme.workspaceId, agent.id, {
        expectedUpdatedAt: updated.updatedAt,
        ...config,
        temperature: 0.5,
      });
      expect(kept.replyStyle).toEqual(style);
    });

    it('saves the tool calls per turn (default 3) and keeps them when a save leaves them out (D-267)', async () => {
      const owner = actorOf(acme);
      const agent = await createAgent(owner, acme.workspaceId, {
        name: uniqueName('Looker'),
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
      });
      expect(agent.maxToolCalls).toBe(3);
      const config = {
        name: agent.name,
        purpose: agent.purpose,
        provider: agent.provider,
        model: agent.model,
        systemPrompt: agent.systemPrompt,
        temperature: agent.temperature,
        maxTokens: agent.maxTokens,
        dailyBudgetPence: agent.dailyBudgetPence,
      };
      const updated = await updateAgent(owner, acme.workspaceId, agent.id, {
        expectedUpdatedAt: agent.updatedAt,
        ...config,
        maxToolCalls: 6,
      });
      expect(updated.maxToolCalls).toBe(6);
      expect((await ledgerOf(acme, agent.id)).at(-1)).toMatchObject({
        type: 'agent.updated',
        payload: { before: { maxToolCalls: 3 }, after: { maxToolCalls: 6 } },
      });
      const kept = await updateAgent(owner, acme.workspaceId, agent.id, {
        expectedUpdatedAt: updated.updatedAt,
        ...config,
        temperature: 0.5,
      });
      expect(kept.maxToolCalls).toBe(6);
      await expect(
        updateAgent(owner, acme.workspaceId, agent.id, {
          expectedUpdatedAt: kept.updatedAt,
          ...config,
          maxToolCalls: 9,
        }),
      ).rejects.toMatchObject({ code: 'validation_failed' });
    });

    it('switches the model, records before and after, and takes effect on the next read (FR-42)', async () => {
      const owner = actorOf(acme);
      const agent = await createAgent(owner, acme.workspaceId, {
        name: uniqueName('Switcher'),
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
      });
      const updated = await updateAgent(owner, acme.workspaceId, agent.id, {
        expectedUpdatedAt: agent.updatedAt,
        name: agent.name,
        purpose: agent.purpose,
        provider: 'openai',
        model: 'gpt-5-mini',
        systemPrompt: 'You are precise.',
        temperature: 0.7,
        maxTokens: 4000,
        dailyBudgetPence: 2500,
      });
      expect(updated).toMatchObject({ provider: 'openai', model: 'gpt-5-mini', temperature: 0.7 });
      expect(await getAgent(actorOf(acme, 'viewer'), acme.workspaceId, agent.id)).toMatchObject({
        provider: 'openai',
        model: 'gpt-5-mini',
        maxTokens: 4000,
        dailyBudgetPence: 2500,
      });
      const entry = (await ledgerOf(acme, agent.id)).at(-1);
      expect(entry).toMatchObject({
        type: 'agent.updated',
        summary: `${agent.name} configuration updated (model claude-sonnet-5-5 → gpt-5-mini)`,
        payload: {
          before: { provider: 'anthropic', model: 'claude-sonnet-5-5', temperature: 0.3 },
          after: {
            provider: 'openai',
            model: 'gpt-5-mini',
            temperature: 0.7,
            promptHash: promptHash('You are precise.'),
          },
          systemPrompt: { before: agent.systemPrompt, after: 'You are precise.' },
        },
      });

      // Saving the same values writes nothing.
      const before = (await ledgerOf(acme, agent.id)).length;
      await updateAgent(owner, acme.workspaceId, agent.id, {
        expectedUpdatedAt: updated.updatedAt,
        name: updated.name,
        purpose: updated.purpose,
        provider: updated.provider,
        model: updated.model,
        systemPrompt: updated.systemPrompt,
        temperature: updated.temperature,
        maxTokens: updated.maxTokens,
        dailyBudgetPence: updated.dailyBudgetPence,
      });
      expect(await ledgerOf(acme, agent.id)).toHaveLength(before);
    });

    it('catches a save made from an older copy and refuses a disconnected provider', async () => {
      const owner = actorOf(acme);
      const agent = await createAgent(owner, acme.workspaceId, {
        name: uniqueName('Contended'),
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
      });
      const base = {
        name: agent.name,
        purpose: agent.purpose,
        provider: agent.provider,
        model: agent.model,
        systemPrompt: agent.systemPrompt,
        temperature: agent.temperature,
        maxTokens: agent.maxTokens,
        dailyBudgetPence: agent.dailyBudgetPence,
      };
      await updateAgent(owner, acme.workspaceId, agent.id, {
        ...base,
        expectedUpdatedAt: agent.updatedAt,
        maxTokens: 3000,
      });
      await expect(
        updateAgent(owner, acme.workspaceId, agent.id, {
          ...base,
          expectedUpdatedAt: agent.updatedAt,
          maxTokens: 5000,
        }),
      ).rejects.toThrow(new Conflict(AGENT_COPY.changed));
      const fresh = await getAgent(owner, acme.workspaceId, agent.id);
      await expect(
        updateAgent(owner, acme.workspaceId, agent.id, {
          ...base,
          expectedUpdatedAt: fresh.updatedAt,
          provider: 'google',
          model: 'gemini-2.5-flash',
        }),
      ).rejects.toThrow(AGENT_COPY.providerDisconnected('Google Gemini'));
    });
  });

  describe('access', () => {
    it('grants and revokes contracts, knowledge and subscriptions as one set, and the gateway follows', async () => {
      const owner = actorOf(acme);
      const ws = acme.workspaceId;
      const issue = await createContract(owner, ws, {
        name: 'guest.issue.access_test',
        title: 'Report a fault',
        risk: 'low',
        fields: [{ name: 'reservationId', type: 'string', required: true }],
      });
      const refund = await createContract(owner, ws, refundInput('billing.refund.access_test'));
      const agent = await createAgent(owner, ws, {
        name: uniqueName('Guest Experience'),
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
      });
      const sourceId = newId('ks');
      await withTenant(owner.tenant, (tx) =>
        tx
          .insert(schema.knowledgeSources)
          .values({ id: sourceId, orgId: acme.orgId, workspaceId: ws, name: 'House rules' }),
      );
      const knowledge: AgentKnowledgeCatalog = {
        list: async () => [
          { id: sourceId, name: 'House rules', kind: 'upload', plugin: null, chunkCount: 9 },
        ],
      };

      await expect(
        setAgentAccess(owner, ws, agent.id, {
          expectedUpdatedAt: agent.updatedAt,
          contractIds: [issue.id, refund.id],
          knowledgeSourceIds: [],
          subscribes: [],
        }),
      ).rejects.toThrow(AGENT_COPY.confirmHighRisk);
      await expect(
        setAgentAccess(owner, ws, agent.id, {
          expectedUpdatedAt: agent.updatedAt,
          contractIds: [],
          knowledgeSourceIds: [newId('ks')],
          subscribes: [],
        }),
      ).rejects.toThrow(AGENT_COPY.knowledgeUnknown);

      const saved = await setAgentAccess(
        owner,
        ws,
        agent.id,
        {
          expectedUpdatedAt: agent.updatedAt,
          contractIds: [issue.id, refund.id],
          knowledgeSourceIds: [sourceId],
          subscribes: ['guest.message.received'],
          confirmHighRisk: true,
        },
        { knowledge },
      );
      expect(saved.contracts.map((c) => c.name).sort()).toEqual([issue.name, refund.name].sort());
      expect(saved.knowledgeSourceIds).toEqual([sourceId]);
      // The default catalogue reads knowledge_sources (D-121); no chunk count until indexed.
      expect((await getAgentPage(owner, ws, agent.id)).knowledge).toEqual([
        { id: sourceId, name: 'House rules', kind: 'upload', plugin: null, chunkCount: null },
      ]);
      expect(saved.subscribes).toEqual(['guest.message.received']);
      expect(saved.updatedAt).not.toBe(agent.updatedAt);

      // The contract side sees the same grants (D-120).
      const contractPage = await getContractPage(owner, ws, issue.id);
      expect(contractPage.agents.find((a) => a.id === agent.id)).toMatchObject({
        name: agent.name,
        granted: true,
      });
      const deps = { clock, router: noRouting };
      expect(
        (await publish(owner.tenant, agentCall(acme, agent.id, issue.name), deps)).accepted,
      ).toBe(true);

      // Revoke one, keep the other; the old copy is refused.
      await expect(
        setAgentAccess(owner, ws, agent.id, {
          expectedUpdatedAt: agent.updatedAt,
          contractIds: [refund.id],
          knowledgeSourceIds: [sourceId],
          subscribes: ['guest.message.received'],
        }),
      ).rejects.toThrow(new Conflict(AGENT_COPY.changed));
      const revoked = await setAgentAccess(
        owner,
        ws,
        agent.id,
        {
          expectedUpdatedAt: saved.updatedAt,
          contractIds: [refund.id],
          knowledgeSourceIds: [sourceId],
          subscribes: ['guest.message.received'],
        },
        { knowledge },
      );
      expect(revoked.contracts.map((c) => c.id)).toEqual([refund.id]);
      const blocked = await publish(owner.tenant, agentCall(acme, agent.id, issue.name), deps);
      expect(blocked.accepted).toBe(false);

      const entries = (await ledgerOf(acme, agent.id)).filter(
        (e) => e.type === 'agent.permissions',
      );
      expect(entries.map((e) => e.summary)).toEqual([
        `${agent.name} access changed: granted ${[issue.name, refund.name].join(', ')}`,
        `${agent.name} access changed: revoked ${issue.name}`,
      ]);
      expect(entries[0]?.payload).toMatchObject({
        knowledge: { added: [sourceId], removed: [] },
        subscribes: { added: ['guest.message.received'], removed: [] },
        confirmedHighRisk: true,
      });

      // Knowledge or subscriptions only.
      const subs = await setAgentAccess(
        owner,
        ws,
        agent.id,
        {
          expectedUpdatedAt: revoked.updatedAt,
          contractIds: [refund.id],
          knowledgeSourceIds: [sourceId],
          subscribes: [],
        },
        { knowledge },
      );
      expect(subs.subscribes).toEqual([]);
      expect((await ledgerOf(acme, agent.id)).at(-1)?.summary).toBe(
        `${agent.name} access changed: knowledge or subscriptions`,
      );
    });

    it('never newly grants a deprecated contract but keeps an existing grant', async () => {
      const owner = actorOf(acme);
      const ws = acme.workspaceId;
      const old = await createContract(owner, ws, {
        name: 'booking.amend.access_test',
        title: 'Amend a booking',
        fields: [{ name: 'reservationId', type: 'string', required: true }],
      });
      const agent = await createAgent(owner, ws, {
        name: uniqueName('Reservations'),
        provider: 'openai',
        model: 'gpt-5',
      });
      await deprecateContract(owner, ws, old.id);
      await expect(
        setAgentAccess(owner, ws, agent.id, {
          expectedUpdatedAt: agent.updatedAt,
          contractIds: [old.id],
          knowledgeSourceIds: [],
          subscribes: [],
        }),
      ).rejects.toThrow(AGENT_COPY.contractDeprecated(old.name));
      await expect(
        setAgentAccess(owner, ws, agent.id, {
          expectedUpdatedAt: agent.updatedAt,
          contractIds: [newId('ctr')],
          knowledgeSourceIds: [],
          subscribes: [],
        }),
      ).rejects.toThrow(AGENT_COPY.contractUnknown);
    });
  });

  describe('pause, activate and delete', () => {
    it('pauses and activates with ledger entries, and activation needs the provider', async () => {
      const owner = actorOf(acme);
      const agent = await createAgent(owner, acme.workspaceId, {
        name: uniqueName('Pausable'),
        provider: 'openai',
        model: 'gpt-5-mini',
      });
      expect((await pauseAgent(owner, acme.workspaceId, agent.id)).status).toBe('paused');
      await expect(pauseAgent(owner, acme.workspaceId, agent.id)).rejects.toThrow(
        new Conflict(AGENT_COPY.alreadyPaused),
      );
      expect((await activateAgent(owner, acme.workspaceId, agent.id)).status).toBe('active');
      await expect(activateAgent(owner, acme.workspaceId, agent.id)).rejects.toThrow(
        new Conflict(AGENT_COPY.alreadyActive),
      );
      expect((await ledgerOf(acme, agent.id)).map((e) => [e.type, e.summary]).slice(1)).toEqual([
        ['agent.paused', `${agent.name} paused`],
        ['agent.activated', `${agent.name} activated`],
      ]);
      await expect(
        pauseAgent(actorOf(acme, 'approver'), acme.workspaceId, agent.id),
      ).rejects.toBeInstanceOf(Forbidden);
    });

    it('deletes with the typed name, lists the flows that use it and removes its access (D-12)', async () => {
      const owner = actorOf(acme);
      const ws = acme.workspaceId;
      const contract = await createContract(owner, ws, {
        name: 'guest.checkin.delete_test',
        title: 'Request early check-in',
        fields: [{ name: 'reservationId', type: 'string', required: true }],
      });
      const agent = await createAgent(owner, ws, {
        name: uniqueName('Operations Policy'),
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        contractIds: [contract.id],
        subscribes: ['ops.request.received'],
      });
      const draft = blankFlowDraft({ kind: 'event', name: 'ops.request.received' });
      const flow = await createFlow(owner, ws, {
        name: 'Early check-in',
        draft: {
          ...draft,
          nodes: [
            ...draft.nodes,
            {
              id: 'n2',
              type: 'agent',
              name: 'Apply policy',
              x: 400,
              y: 180,
              cfg: { agentId: agent.id, instruction: 'Decide.', decisions: ['approve', 'review'] },
            },
          ],
        },
      });
      const page = await getAgentPage(owner, ws, agent.id);
      expect(page.flows).toEqual([{ id: flow.id, name: 'Early check-in' }]);

      await expect(
        deleteAgent(owner, ws, agent.id, { confirmName: 'operations policy' }),
      ).rejects.toThrow(AGENT_COPY.confirmName(agent.name));
      const deleted = await deleteAgent(owner, ws, agent.id, { confirmName: agent.name });
      expect(deleted.usedByFlows).toEqual([{ id: flow.id, name: 'Early check-in' }]);

      await expect(getAgent(owner, ws, agent.id)).rejects.toThrow(
        new NotFound(AGENT_COPY.notFound),
      );
      expect((await listAgents(owner, ws)).map((a) => a.id)).not.toContain(agent.id);
      const grants = await withTenant(owner.tenant, (tx) =>
        tx
          .select()
          .from(schema.agentContracts)
          .where(eq(schema.agentContracts.agentId, agent.id as AgentId)),
      );
      expect(grants).toEqual([]);
      const entry = (await ledgerOf(acme, agent.id)).at(-1);
      expect(entry).toMatchObject({
        type: 'agent.deleted',
        summary: `${agent.name} deleted`,
        payload: {
          usedByFlows: [flow.id],
          contractsRevoked: [contract.id],
          subscriptionsRemoved: ['ops.request.received'],
        },
      });
      // The name is free again.
      await createAgent(owner, ws, { name: agent.name, provider: 'openai', model: 'gpt-5' });
      await expect(pauseAgent(owner, ws, agent.id)).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe('providers', () => {
    it('lists the agents on a provider and pauses them when it is disconnected (FR-121, D-117)', async () => {
      const org = await signUp('Provider Pauses');
      await connect(org, 'anthropic');
      const owner = actorOf(org);
      const a = await createAgent(owner, org.workspaceId, {
        name: 'Concierge',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
      });
      const b = await createAgent(owner, org.workspaceId, {
        name: 'Night desk',
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
      });
      await pauseAgent(owner, org.workspaceId, b.id);
      const view = await listModelProviders(owner.tenant);
      expect(view.providers.find((p) => p.provider === 'anthropic')?.usedBy).toEqual([
        { id: a.id, name: 'Concierge' },
        { id: b.id, name: 'Night desk' },
      ]);
      const result = await disconnectProvider(owner, 'anthropic');
      expect(result.agentsPaused).toEqual([{ id: a.id, name: 'Concierge' }]);
      expect((await getAgent(owner, org.workspaceId, a.id)).status).toBe('paused');
      await expect(activateAgent(owner, org.workspaceId, a.id)).rejects.toThrow(
        AGENT_COPY.providerDisconnected('Anthropic'),
      );
    });
  });

  describe('read model', () => {
    it('lists rows with links and usage, and an empty activity until runs use the agent', async () => {
      const owner = actorOf(acme);
      const rows = await listAgentRows(actorOf(acme, 'viewer'), acme.workspaceId, {
        now: () => new Date('2026-12-05T10:00:00.000Z'),
      });
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row.usage).toEqual({ spendTodayMicroPence: 0, turnsToday: 0, stepsToday: 0 });
      }
      const sorted = rows.map((r) => r.name.toLowerCase());
      expect(sorted).toEqual([...sorted].sort());
      const [first] = rows;
      if (!first) throw new Error('no agent');
      expect(await getAgentActivity(owner, acme.workspaceId, first.id)).toEqual({
        turns: [],
        turns24h: 0,
        steps: [],
      });
    });
  });

  describe('conversation turns (T3.8, D-123)', () => {
    it('shows turns on the Activity tab and adds their cost to usage today', async () => {
      const org = await signUp('Turns Ltd');
      const owner = actorOf(org);
      const contracts = await seedSampleContracts(owner, org.workspaceId, 'arvel');
      const [guest] = await seedSampleAgents(owner, org.workspaceId, 'arvel', contracts);
      if (!guest) throw new Error('no agent');
      const agentId = guest.agentId as AgentId;
      const turns: [string, string | null, string | null, number][] = [
        ['2026-12-04T09:00:00.000Z', 'answered', 'Too old for today', 1_000_000],
        ['2026-12-05T09:00:00.000Z', 'called_contract', 'Can I check in early?', 2_500_000],
        ['2026-12-05T09:30:00.000Z', 'blocked', 'Move my booking', 1_500_000],
        ['2026-12-05T09:45:00.000Z', 'skipped', 'Hello?', 0],
        ['2026-12-05T09:50:00.000Z', null, null, 0],
      ];
      for (const [ts, action, message, cost] of turns) {
        const published = await publish(
          owner.tenant,
          {
            workspaceId: org.workspaceId,
            name: 'guest.message.received',
            data: message ? { message } : {},
            source: { kind: 'human', id: org.userId, label: ACTOR_LABEL },
            principal: { kind: 'session', userId: org.userId },
          },
          { clock: { now: () => new Date(ts) }, router: noRouting },
        );
        await withTenant(owner.tenant, (tx) =>
          tx.insert(agentTurns).values({
            id: newId('turn'),
            orgId: org.orgId,
            workspaceId: org.workspaceId,
            agentId,
            eventId: published.event.id as EventId,
            correlationId: published.event.correlationId as never,
            message,
            status: action ? 'completed' : 'running',
            action: action as never,
            contractName: action === 'called_contract' ? 'guest.checkin.early_request' : null,
            costMicroPence: cost,
            createdAt: ts,
          }),
        );
      }
      const now = () => new Date('2026-12-05T10:00:00.000Z');
      const activity = await getAgentActivity(owner, org.workspaceId, agentId, { now });
      expect(activity.turns.map((t) => [t.outcome, t.message, t.costMicroPence])).toEqual([
        ['working', 'guest.message.received', 0],
        ['skipped', 'Hello?', 0],
        ['blocked', 'Move my booking', 1_500_000],
        ['called_contract', 'Can I check in early?', 2_500_000],
        ['answered', 'Too old for today', 1_000_000],
      ]);
      expect(activity.turns[3]?.contractName).toBe('guest.checkin.early_request');
      // Skipped turns are not counted; the one from yesterday morning is more than 24 hours ago.
      expect(activity.turns24h).toBe(3);
      const rows = await listAgentRows(owner, org.workspaceId, { now });
      expect(rows.find((r) => r.id === agentId)?.usage).toEqual({
        spendTodayMicroPence: 4_000_000,
        turnsToday: 3,
        stepsToday: 0,
      });
    });
  });

  describe('seed', () => {
    it('creates the prototype agents with their grants and subscriptions, once', async () => {
      const org = await signUp('Northquay Group');
      const owner = actorOf(org);
      const contracts = await seedSampleContracts(owner, org.workspaceId, 'arvel');
      const first = await seedSampleAgents(owner, org.workspaceId, 'arvel', contracts);
      expect(first.map((a) => [a.key, a.created])).toEqual([
        ['guest', true],
        ['ops', true],
        ['maint', true],
        ['rev', true],
      ]);
      const again = await seedSampleAgents(owner, org.workspaceId, 'arvel', contracts);
      expect(again.every((a) => !a.created)).toBe(true);
      const guest = await getAgent(owner, org.workspaceId, first[0]?.agentId ?? '');
      const sample = SAMPLE_AGENTS.find((a) => a.key === 'guest');
      expect(guest).toMatchObject({
        name: 'Guest Experience',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        dailyBudgetPence: 4000,
        maxTokens: 4000,
        subscribes: ['guest.message.received'],
        systemPrompt: sample?.systemPrompt,
      });
      const names = SAMPLE_CONTRACTS.filter((c) => ['checkin', 'issue', 'refund'].includes(c.key))
        .map((c) => c.name)
        .sort();
      expect(guest.contracts.map((c) => c.name).sort()).toEqual(names);
    });
  });

  describe('tenant isolation', () => {
    it('never shows or changes another tenant’s agent', async () => {
      const agent = await createAgent(actorOf(acme), acme.workspaceId, {
        name: uniqueName('Private'),
        provider: 'openai',
        model: 'gpt-5',
      });
      await expect(getAgent(actorOf(bravo), acme.workspaceId, agent.id)).rejects.toBeInstanceOf(
        NotFound,
      );
      await expect(getAgent(actorOf(bravo), bravo.workspaceId, agent.id)).rejects.toThrow(
        new NotFound(AGENT_COPY.notFound),
      );
      await expect(pauseAgent(actorOf(bravo), bravo.workspaceId, agent.id)).rejects.toBeInstanceOf(
        NotFound,
      );
      await expect(
        deleteAgent(actorOf(bravo), bravo.workspaceId, agent.id, { confirmName: agent.name }),
      ).rejects.toBeInstanceOf(NotFound);
      expect(await listAgents(actorOf(bravo), bravo.workspaceId)).toEqual([]);
      await expect(getAgent(actorOf(acme), acme.workspaceId, 'ag_nope')).rejects.toBeInstanceOf(
        NotFound,
      );
      const stored = await withTenant(actorOf(acme).tenant, (tx) =>
        tx
          .select({ status: schema.agents.status })
          .from(schema.agents)
          .where(
            and(
              eq(schema.agents.id, agent.id as AgentId),
              inArray(schema.agents.workspaceId, [acme.workspaceId]),
            ),
          ),
      );
      expect(stored).toEqual([{ status: 'active' }]);
    });

    it('keeps the ledger chain verifiable', async () => {
      const result = await verify(actorOf(acme).tenant, acme.workspaceId, { record: false });
      expect(result.ok).toBe(true);
    });
  });
});
