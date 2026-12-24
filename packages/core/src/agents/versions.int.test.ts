// Agent versions, restore and duplicate against the real migrations and roles (D-261, D-262,
// FR-32, FR-42): a version per saved change with its author and note, none for a save that
// changes nothing, the field-by-field comparison, restore as a new version (high-risk grants
// confirmed, deprecated contracts skipped, `agent.updated` naming the version), duplicate of an
// agent and of a Jev (paused, version 1, `agent.created` naming the source), the migration's
// backfill building the same snapshot as the service, role checks and tenant isolation.

import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  newId,
  orgDataKeyStore,
  runMigrations,
  schema,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  AGENT_COPY,
  AGENT_VERSION_COPY,
  Conflict,
  Forbidden,
  type JevRulesInput,
  NotFound,
  readAgentSnapshot,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createContract,
  deprecateContract,
  grantContractToAgent,
  revokeContractFromAgent,
} from '../contracts/manage';
import { seedSampleContracts } from '../contracts/sample-contracts';
import { setAgentBudget } from '../guardrails/guardrails';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { connectProvider } from '../providers/manage';
import { setUpJevForTests } from '../test/jev';
import type { AgentActor } from './access';
import { duplicateAgent, getDuplicateOptions } from './duplicate';
import {
  compareAgentVersions,
  getAgentHistory,
  previewAgentRestore,
  restoreAgentVersion,
} from './history';
import { createJev, getJev, setJevAccess, updateJev } from './jev';
import type { AgentKnowledgeCatalog } from './knowledge';
import { createAgent, setAgentAccess, updateAgent } from './manage';
import { getAgent } from './query';
import { buildAgentSnapshot } from './versions';

const { agentVersions, ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const providers = scriptedProviders();
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';
const MESSAGE = 'guest.message.received';
const ISSUE = 'guest.issue.report';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@versions.example`,
      password: 'correct horse battery staple',
      organisationName: `Versions ${counter}`,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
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

async function connected(): Promise<SignUpCreated> {
  const created = await signUp();
  await connectProvider(
    actorOf(created),
    { provider: 'anthropic', apiKey: 'test-key-anthropic-0123456789abcdef', routing: 'eu' },
    { vault, keyTesters: providers.adapters },
  );
  return created;
}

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

const refundInput = (name: string) => ({
  name,
  title: 'Request a refund',
  risk: 'high' as const,
  approvalPolicy: 'Always, by Finance',
  fields: [{ name: 'reservationId', type: 'string' as const, required: true }],
});

const RULES: JevRulesInput = {
  rules: [
    {
      id: 'fault',
      name: 'Heating fault',
      event: MESSAGE,
      match: 'all',
      conditions: [{ field: 'message', op: 'contains', value: 'heating', ignoreCase: true }],
      action: {
        kind: 'contract',
        contract: ISSUE,
        fields: {
          reservationId: '{{ event.data.reservationId }}',
          unit: '{{ event.data.unit }}',
          category: 'heating',
          description: '{{ event.data.message }}',
          conversationId: '{{ event.data.conversationId }}',
        },
      },
    },
  ],
  otherwise: null,
};

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('agent versions (D-261)', () => {
  it('records a version per saved change with author and note, none when nothing changed', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const issue = await createContract(owner, ws, {
      name: 'guest.issue.versions_test',
      title: 'Report a fault',
      risk: 'low',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    const agent = await createAgent(owner, ws, {
      name: 'Front desk',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });
    const saved = await updateAgent(owner, ws, agent.id, {
      expectedUpdatedAt: agent.updatedAt,
      name: agent.name,
      purpose: agent.purpose,
      provider: agent.provider,
      model: agent.model,
      systemPrompt: `${agent.systemPrompt}\nBe warm.`,
      temperature: 0.5,
      maxTokens: agent.maxTokens,
      dailyBudgetPence: agent.dailyBudgetPence,
      note: '  Warmer replies  ',
    });
    // The same configuration again adds no version.
    const same = await updateAgent(owner, ws, agent.id, {
      expectedUpdatedAt: saved.updatedAt,
      name: saved.name,
      purpose: saved.purpose,
      provider: saved.provider,
      model: saved.model,
      systemPrompt: saved.systemPrompt,
      temperature: saved.temperature,
      maxTokens: saved.maxTokens,
      dailyBudgetPence: saved.dailyBudgetPence,
      note: 'Nothing',
    });
    await setAgentAccess(owner, ws, agent.id, {
      expectedUpdatedAt: same.updatedAt,
      contractIds: [],
      knowledgeSourceIds: [],
      subscribes: [MESSAGE],
      note: 'Listens to guests',
    });
    await grantContractToAgent(owner, ws, issue.id, agent.id);
    await revokeContractFromAgent(owner, ws, issue.id, agent.id);
    // The Guardrails page's budget is a saved change too (D-261).
    const guardrails = {
      ...owner,
      workspace: { id: ws },
      user: { id: created.userId, name: ACTOR_LABEL },
    };
    await setAgentBudget(guardrails, agent.id, { dailyBudgetPence: agent.dailyBudgetPence + 100 });

    const history = await getAgentHistory(actorOf(created, 'viewer'), ws, agent.id);
    expect(history).toMatchObject({ agentId: agent.id, kind: 'llm', current: 6 });
    expect(
      history.versions.map((v) => [v.version, v.change, v.note, v.author, v.restoredFrom]),
    ).toEqual([
      [6, 'configuration', null, ACTOR_LABEL, null],
      [5, 'access', null, ACTOR_LABEL, null],
      [4, 'access', null, ACTOR_LABEL, null],
      [3, 'access', 'Listens to guests', ACTOR_LABEL, null],
      [2, 'configuration', 'Warmer replies', ACTOR_LABEL, null],
      [1, 'created', null, ACTOR_LABEL, null],
    ]);

    const [stored] = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ snapshot: agentVersions.snapshot })
        .from(agentVersions)
        .where(eq(agentVersions.agentId, agent.id as AgentId))
        .orderBy(agentVersions.version)
        .limit(1),
    );
    expect(readAgentSnapshot(stored?.snapshot)).toMatchObject({
      kind: 'llm',
      name: 'Front desk',
      model: 'claude-sonnet-5-5',
      temperature: 0.3,
      contracts: [],
      subscribes: [],
    });

    const compared = await compareAgentVersions(actorOf(created, 'viewer'), ws, agent.id, 1, 4);
    expect(compared.entries.map((e) => e.key)).toEqual([
      'systemPrompt',
      'temperature',
      'contracts',
      'subscribes',
    ]);
    expect(compared.entries[2]).toMatchObject({ added: [issue.name], removed: [] });
    expect((await compareAgentVersions(owner, ws, agent.id, 1, 1)).entries).toEqual([]);
    await expect(compareAgentVersions(owner, ws, agent.id, 1, 9)).rejects.toThrow(
      AGENT_VERSION_COPY.versionMissing,
    );
    // Notes may name people: they never reach the ledger (D-95).
    const ledger = await ledgerOf(created, agent.id);
    expect(JSON.stringify(ledger)).not.toContain('Warmer replies');
  });

  it('restores an earlier version as a new one, confirming high-risk grants and skipping deprecated contracts', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const refund = await createContract(owner, ws, refundInput('billing.refund.versions_test'));
    const old = await createContract(owner, ws, {
      name: 'booking.amend.versions_test',
      title: 'Amend a booking',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    const sourceId = newId('ks');
    await withTenant(owner.tenant, (tx) =>
      tx
        .insert(schema.knowledgeSources)
        .values({ id: sourceId, orgId: created.orgId, workspaceId: ws, name: 'House rules' }),
    );
    const knowledge: AgentKnowledgeCatalog = {
      list: async () => [
        { id: sourceId, name: 'House rules', kind: 'upload', plugin: null, chunkCount: 9 },
      ],
    };
    const agent = await createAgent(owner, ws, {
      name: 'Reservations',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      contractIds: [refund.id, old.id],
      subscribes: [MESSAGE],
      confirmHighRisk: true,
    });
    const v2 = await setAgentAccess(
      owner,
      ws,
      agent.id,
      {
        expectedUpdatedAt: agent.updatedAt,
        contractIds: [refund.id, old.id],
        knowledgeSourceIds: [sourceId],
        subscribes: [MESSAGE],
      },
      { knowledge },
    );
    const v3 = await setAgentAccess(owner, ws, agent.id, {
      expectedUpdatedAt: v2.updatedAt,
      contractIds: [],
      knowledgeSourceIds: [],
      subscribes: [],
    });
    const v4 = await updateAgent(owner, ws, agent.id, {
      expectedUpdatedAt: v3.updatedAt,
      name: 'Reservations',
      purpose: v3.purpose,
      provider: 'anthropic',
      model: 'claude-haiku-5-5',
      systemPrompt: 'You are terse.',
      temperature: 0.1,
      maxTokens: 500,
      dailyBudgetPence: 300,
    });
    await deprecateContract(owner, ws, old.id);

    // What the confirmation shows.
    const preview = await previewAgentRestore(owner, ws, agent.id, 2, { knowledge });
    expect(preview).toMatchObject({
      version: 2,
      current: 4,
      highRiskContracts: [refund.name],
      skippedContracts: [old.name],
      skippedKnowledge: [],
    });
    expect(preview.entries.map((e) => e.key)).toEqual([
      'model',
      'systemPrompt',
      'temperature',
      'maxTokens',
      'dailyBudgetPence',
      'contracts',
      'knowledge',
      'subscribes',
    ]);

    const restore = { version: 2, expectedUpdatedAt: v4.updatedAt, note: 'Back to v2' };
    await expect(
      restoreAgentVersion(actorOf(created, 'viewer'), ws, agent.id, restore),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(restoreAgentVersion(owner, ws, agent.id, restore, { knowledge })).rejects.toThrow(
      AGENT_COPY.confirmHighRisk,
    );
    await expect(
      restoreAgentVersion(owner, ws, agent.id, { ...restore, expectedUpdatedAt: v3.updatedAt }),
    ).rejects.toThrow(AGENT_COPY.changed);
    const restored = await restoreAgentVersion(
      owner,
      ws,
      agent.id,
      { ...restore, confirmHighRisk: true },
      { knowledge },
    );
    expect(restored).toEqual({
      version: 5,
      restoredFrom: 2,
      skippedContracts: [old.name],
      skippedKnowledge: [],
    });
    const now = await getAgent(owner, ws, agent.id);
    expect(now).toMatchObject({
      model: 'claude-sonnet-5-5',
      systemPrompt: agent.systemPrompt,
      temperature: 0.3,
      dailyBudgetPence: 1000,
      knowledgeSourceIds: [sourceId],
      subscribes: [MESSAGE],
      contracts: [{ id: refund.id, name: refund.name }],
    });
    const history = await getAgentHistory(owner, ws, agent.id);
    expect(history.versions[0]).toMatchObject({
      version: 5,
      change: 'restored',
      restoredFrom: 2,
      note: 'Back to v2',
    });
    const ledger = await ledgerOf(created, agent.id);
    const entry = ledger.find((l) => l.type === 'agent.updated' && 'restoredFrom' in l.payload);
    expect(entry).toMatchObject({
      summary: 'Reservations restored to the configuration of version 2',
      payload: {
        restoredFrom: 2,
        version: 5,
        before: { model: 'claude-haiku-5-5' },
        after: { model: 'claude-sonnet-5-5' },
        systemPrompt: { before: 'You are terse.', after: agent.systemPrompt },
        skipped: { contracts: [{ id: old.id, name: old.name }], knowledge: [] },
      },
    });
    expect(ledger.at(-2)).toMatchObject({
      type: 'agent.permissions',
      payload: { confirmedHighRisk: true },
    });
    expect(JSON.stringify(ledger)).not.toContain('Back to v2');

    // The current configuration, or a version that only differs by what is skipped: nothing to do.
    await expect(
      restoreAgentVersion(owner, ws, agent.id, {
        version: 5,
        expectedUpdatedAt: now.updatedAt,
      }),
    ).rejects.toThrow(AGENT_VERSION_COPY.sameAsCurrent(5));
    await expect(
      restoreAgentVersion(
        owner,
        ws,
        agent.id,
        {
          version: 2,
          expectedUpdatedAt: now.updatedAt,
          confirmHighRisk: true,
        },
        { knowledge },
      ),
    ).rejects.toBeInstanceOf(Conflict);
    expect((await verify(owner.tenant, ws, { record: false })).ok).toBe(true);
  });

  it('restores a Jev’s rules and keeps them within its grants and subscriptions', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    await setUpJevForTests(owner, vault);
    const contracts = await seedSampleContracts(owner as never, ws, 'arvel');
    const issueId = contracts.find((c) => c.key === 'issue')?.contractId as string;
    const jev = await createJev(owner, ws, {
      name: 'Front desk rules',
      subscribes: [MESSAGE],
      contractIds: [issueId],
      rules: RULES,
    });
    const v2 = await updateJev(owner, ws, jev.id, {
      expectedUpdatedAt: jev.updatedAt,
      name: jev.name,
      purpose: jev.purpose,
      rules: { rules: [], otherwise: { kind: 'nothing' } },
      note: 'Rules off for now',
    });
    const v3 = await setJevAccess(owner, ws, jev.id, {
      expectedUpdatedAt: v2.updatedAt,
      contractIds: [],
      subscribes: [MESSAGE],
    });
    const compared = await compareAgentVersions(owner, ws, jev.id, 1, 2);
    expect(compared.entries).toEqual([
      expect.objectContaining({
        kind: 'rules',
        changes: [
          expect.objectContaining({ change: 'removed', label: 'Rule 1 (Heating fault)' }),
          expect.objectContaining({ change: 'added', label: 'Otherwise', after: 'Do nothing' }),
        ],
      }),
    ]);
    const restored = await restoreAgentVersion(owner, ws, jev.id, {
      version: 1,
      expectedUpdatedAt: v3.updatedAt,
    });
    expect(restored.version).toBe(4);
    const now = await getJev(owner, ws, jev.id);
    expect(now.rules.rules.map((r) => r.id)).toEqual(['fault']);
    expect(now.contracts.map((c) => c.id)).toEqual([issueId]);
    const history = await getAgentHistory(owner, ws, jev.id);
    expect(history.versions.map((v) => [v.version, v.change])).toEqual([
      [4, 'restored'],
      [3, 'access'],
      [2, 'configuration'],
      [1, 'created'],
    ]);
  });
});

describe('duplicate agent (D-262)', () => {
  it('copies an agent as a paused version 1 with what was asked for, and names the source', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    const refund = await createContract(owner, ws, refundInput('billing.refund.copy_test'));
    const source = await createAgent(owner, ws, {
      name: 'Guest Experience',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      contractIds: [refund.id],
      subscribes: [MESSAGE],
      confirmHighRisk: true,
    });
    const options = await getDuplicateOptions(actorOf(created, 'viewer'), ws, source.id);
    expect(options).toMatchObject({
      kind: 'llm',
      name: 'Guest Experience',
      suggestedName: 'Copy of Guest Experience',
      contracts: [{ id: refund.id, name: refund.name, risk: 'high', status: 'active' }],
      subscribes: [MESSAGE],
      rulesUseEvents: false,
    });
    const input = {
      name: options.suggestedName,
      copyKnowledge: true,
      copyContracts: true,
      copySubscriptions: false,
    };
    await expect(
      duplicateAgent(actorOf(created, 'viewer'), ws, source.id, input),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(duplicateAgent(owner, ws, source.id, input)).rejects.toThrow(
      AGENT_COPY.confirmHighRisk,
    );
    const copy = await duplicateAgent(owner, ws, source.id, { ...input, confirmHighRisk: true });
    expect(copy).toMatchObject({ kind: 'llm', name: 'Copy of Guest Experience' });
    const agent = await getAgent(owner, ws, copy.id);
    expect(agent).toMatchObject({
      status: 'paused',
      model: source.model,
      systemPrompt: source.systemPrompt,
      contracts: [{ id: refund.id }],
      subscribes: [],
    });
    const history = await getAgentHistory(owner, ws, copy.id);
    expect(history.versions).toEqual([
      expect.objectContaining({
        version: 1,
        change: 'duplicated',
        source: { id: source.id, name: 'Guest Experience' },
      }),
    ]);
    const [entry] = await ledgerOf(created, copy.id);
    expect(entry).toMatchObject({
      type: 'agent.created',
      summary: 'Copy of Guest Experience created as a copy of Guest Experience',
      payload: {
        status: 'paused',
        duplicatedFrom: { id: source.id, name: 'Guest Experience' },
        contracts: [{ id: refund.id, name: refund.name }],
        confirmedHighRisk: true,
      },
    });
    // The next copy is numbered; the name is still unique.
    expect((await getDuplicateOptions(owner, ws, source.id)).suggestedName).toBe(
      'Copy of Guest Experience (2)',
    );
    await expect(
      duplicateAgent(owner, ws, source.id, { ...input, confirmHighRisk: true }),
    ).rejects.toThrow(AGENT_COPY.nameTaken);
  });

  it('copies a Jev only with the subscriptions and grants its rules use', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    await setUpJevForTests(owner, vault);
    const contracts = await seedSampleContracts(owner as never, ws, 'arvel');
    const issueId = contracts.find((c) => c.key === 'issue')?.contractId as string;
    const jev = await createJev(owner, ws, {
      name: 'Front desk rules',
      subscribes: [MESSAGE],
      contractIds: [issueId],
      rules: RULES,
    });
    const options = await getDuplicateOptions(owner, ws, jev.id);
    expect(options).toMatchObject({ kind: 'jev', rulesUseEvents: true, rulesUseContracts: true });
    const input = {
      name: 'Copy of Front desk rules',
      copyKnowledge: false,
      copyContracts: true,
      copySubscriptions: true,
    };
    const noEvents = duplicateAgent(owner, ws, jev.id, { ...input, copySubscriptions: false });
    await expect(noEvents).rejects.toBeInstanceOf(ValidationFailed);
    await expect(noEvents).rejects.toMatchObject({ issues: [{ path: 'copySubscriptions' }] });
    await expect(
      duplicateAgent(owner, ws, jev.id, { ...input, copyContracts: false }),
    ).rejects.toMatchObject({ issues: [{ path: 'copyContracts' }] });
    const copy = await duplicateAgent(owner, ws, jev.id, input);
    const read = await getJev(owner, ws, copy.id);
    expect(read).toMatchObject({ status: 'paused', subscribes: [MESSAGE] });
    expect(read.rules).toEqual(jev.rules);
  });
});

describe('isolation and the migration backfill (D-261)', () => {
  it('never shows another tenant’s history', async () => {
    const a = await connected();
    const b = await signUp();
    const agent = await createAgent(actorOf(a), a.workspaceId, {
      name: 'Private',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
    });
    await expect(getAgentHistory(actorOf(b), b.workspaceId, agent.id)).rejects.toBeInstanceOf(
      NotFound,
    );
    await expect(getAgentHistory(actorOf(b), a.workspaceId, agent.id)).rejects.toBeInstanceOf(
      NotFound,
    );
    await expect(getDuplicateOptions(actorOf(b), b.workspaceId, agent.id)).rejects.toBeInstanceOf(
      NotFound,
    );
  });

  it('builds the same version 1 in SQL as the service builds', async () => {
    const created = await connected();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    await setUpJevForTests(owner, vault);
    const contracts = await seedSampleContracts(owner as never, ws, 'arvel');
    const ids = contracts.map((c) => c.contractId as string).slice(0, 3);
    const sourceId = newId('ks');
    await withTenant(owner.tenant, (tx) =>
      tx
        .insert(schema.knowledgeSources)
        .values({ id: sourceId, orgId: created.orgId, workspaceId: ws, name: 'House rules' }),
    );
    const llm = await createAgent(owner, ws, {
      name: 'Backfilled',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      contractIds: ids,
      subscribes: ['guest.message.received', 'booking.created'],
      confirmHighRisk: true,
    });
    await setAgentAccess(
      owner,
      ws,
      llm.id,
      {
        expectedUpdatedAt: llm.updatedAt,
        contractIds: ids,
        knowledgeSourceIds: [sourceId],
        subscribes: ['guest.message.received', 'booking.created'],
      },
      {
        knowledge: {
          list: async () => [
            { id: sourceId, name: 'House rules', kind: 'upload', plugin: null, chunkCount: 1 },
          ],
        },
      },
    );
    const issueId = contracts.find((c) => c.key === 'issue')?.contractId as string;
    const jev = await createJev(owner, ws, {
      name: 'Backfilled rules',
      subscribes: [MESSAGE],
      contractIds: [issueId],
      rules: RULES,
    });

    // The backfill runs in migration 0047. Settings added by later migrations (tool calls in
    // 0048, the hand-off switch in 0057) and voices (0045, empty when it runs) are absent from a
    // backfilled version; restoring it keeps the agent's own (D-267, D-277, D-230).
    const beforeLaterSettings = (snapshot: unknown) => {
      const {
        maxToolCalls: _calls,
        handoffOnFailure: _handoff,
        voice: _voice,
        ...rest
      } = readAgentSnapshot(snapshot) as Record<string, unknown>;
      return rest;
    };
    const folder = fileURLToPath(new URL('../../../db/migrations/', import.meta.url));
    const file = readdirSync(folder).find((name) => name.endsWith('_agent_versions.sql'));
    if (!file) throw new Error('the agent versions migration is missing');
    const migration = readFileSync(`${folder}${file}`, 'utf8');
    const backfill = migration.slice(
      migration.indexOf('-- backfill:start'),
      migration.indexOf('-- backfill:end'),
    );
    expect(backfill).toContain('INSERT INTO agent_versions');
    // As the migration runs it: before any version exists (superuser, so RLS does not apply).
    await pg.psql(`delete from agent_versions where agent_id in ('${llm.id}', '${jev.id}')`);
    await pg.psql(backfill);

    for (const id of [llm.id, jev.id]) {
      const rows = await withTenant(owner.tenant, (tx) =>
        tx
          .select({
            version: agentVersions.version,
            change: agentVersions.change,
            snapshot: agentVersions.snapshot,
          })
          .from(agentVersions)
          .where(eq(agentVersions.agentId, id as AgentId)),
      );
      expect(rows.map((r) => [r.version, r.change])).toEqual([[1, 'initial']]);
      const built = await withTenant(owner.tenant, (tx) =>
        buildAgentSnapshot(tx, ws, id as AgentId),
      );
      expect(beforeLaterSettings(rows[0]?.snapshot)).toEqual(beforeLaterSettings(built));
    }
  });
});
