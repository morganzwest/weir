// Contracts service against the real migrations and roles, and its effect on the gateway (BUILD_PLAN
// T3.1; SPEC FR-22 #2 and #3, FR-30..32, SEC-01; D-41, D-95, D-115): create, new versions with
// pinned callers, deprecate, grants to agents and API keys with the high-risk confirmation, the
// ledger entries, the grant and deny paths through gateway.publish() and tenant isolation.

import {
  type AgentId,
  type ApiKeyId,
  closeDatabase,
  configureDatabase,
  newId,
  runMigrations,
  schema,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { noRouting, type PublishInput, publish } from '@weir/gateway';
import { verify } from '@weir/ledger';
import {
  CONTRACT_COPY,
  Conflict,
  type CreateContractInput,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../agents/manage';
import { type ApiKeyManager, createApiKey } from '../api-keys/manage';
import { listEventNames } from '../events/query';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { ContractActor } from './access';
import {
  createContract,
  deprecateContract,
  grantContractToAgent,
  grantContractToApiKey,
  publishContractVersion,
  reactivateContract,
  revokeContractFromAgent,
  revokeContractFromApiKey,
} from './manage';
import { getContract, getContractVersion, listContracts, listContractVersions } from './query';
import { SAMPLE_CONTRACTS, seedSampleContracts } from './sample-contracts';

const { ledgerEntries } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';
const clock = createFakeClock('2026-12-05T10:00:00.000Z');

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@contracts.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): ContractActor & ApiKeyManager {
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

async function ledgerOf(created: SignUpCreated) {
  return withTenant(actorOf(created).tenant, (tx) =>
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
}

let agentCounter = 0;
/** A real agent (T3.5, D-120): grants need one. The test tenant has no provider keys. */
async function newAgent(created: SignUpCreated): Promise<AgentId> {
  agentCounter += 1;
  const agent = await createAgent(
    actorOf(created),
    created.workspaceId,
    { name: `Test agent ${agentCounter}`, provider: 'anthropic', model: 'claude-sonnet-5-5' },
    { requireConnectedProvider: false },
  );
  return agent.id as AgentId;
}

let nameCounter = 0;
function checkinInput(patch: Partial<CreateContractInput> = {}): CreateContractInput {
  nameCounter += 1;
  return {
    name: `guest.checkin.request_${nameCounter}`,
    title: 'Request early check-in',
    description: 'Ask operations to bring an arrival forward.',
    fields: [
      { name: 'reservationId', type: 'string', required: true, description: 'Reservation' },
      { name: 'requestedTime', type: 'string', required: true },
    ],
    ...patch,
  };
}

function agentCall(
  created: SignUpCreated,
  agentId: AgentId,
  name: string,
  data: Record<string, unknown>,
  patch: Partial<PublishInput> = {},
): PublishInput {
  return {
    workspaceId: created.workspaceId,
    name,
    data,
    source: { kind: 'agent', id: agentId, label: 'Guest Experience' },
    principal: {
      kind: 'internal',
      service: 'agent',
      id: agentId,
      workspaceId: created.workspaceId,
    },
    idempotencyBasis: { kind: 'agent', triggerEventId: newId('evt'), contractName: name },
    ...patch,
  };
}

describe('contracts service (T3.1)', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('createContract', () => {
    it('stores v1 with its generated schema and writes contract.published', async () => {
      const input = checkinInput();
      const created = await createContract(actorOf(acme), acme.workspaceId, input);
      expect(created).toMatchObject({
        name: input.name,
        title: 'Request early check-in',
        risk: 'medium',
        approvalPolicy: 'None',
        status: 'active',
        currentVersion: 1,
        agentIds: [],
      });
      expect(created.current).toMatchObject({
        version: 1,
        note: 'First version',
        publishedBy: acme.userId,
        jsonSchema: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          title: input.name,
          required: ['reservationId', 'requestedTime'],
          additionalProperties: false,
        },
      });
      expect(created.current.schemaHash).toMatch(/^[0-9a-f]{64}$/);
      const ledger = await ledgerOf(acme);
      expect(ledger.at(-1)).toMatchObject({
        type: 'contract.published',
        summary: `${input.name} v1 created`,
        subject: { kind: 'contract', id: created.id },
        payload: {
          version: 1,
          schemaHash: created.current.schemaHash,
          fields: ['reservationId', 'requestedTime'],
        },
      });
      expect(ledger.at(-1)?.summary).not.toContain(ACTOR_LABEL);
    });

    it('refuses a taken name, bad input and roles without contracts:publish', async () => {
      const input = checkinInput();
      await createContract(actorOf(acme), acme.workspaceId, input);
      await expect(createContract(actorOf(acme), acme.workspaceId, input)).rejects.toThrow(
        new Conflict(CONTRACT_COPY.nameTaken),
      );
      // Another workspace may reuse the name (unique per workspace).
      await expect(createContract(actorOf(bravo), bravo.workspaceId, input)).resolves.toBeTruthy();
      await expect(
        createContract(actorOf(acme), acme.workspaceId, checkinInput({ fields: [] })),
      ).rejects.toBeInstanceOf(ValidationFailed);
      await expect(
        createContract(actorOf(acme, 'viewer'), acme.workspaceId, checkinInput()),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(
        createContract(actorOf(acme), bravo.workspaceId, checkinInput()),
      ).rejects.toBeInstanceOf(NotFound);
    });
  });

  describe('publishContractVersion', () => {
    it('publishes v2, keeps v1 readable, and refuses stale or empty publishes', async () => {
      const owner = actorOf(acme);
      const c = await createContract(owner, acme.workspaceId, checkinInput());
      const v2 = await publishContractVersion(owner, acme.workspaceId, c.id, {
        expectedVersion: 1,
        title: c.title,
        description: c.description,
        fields: [
          { name: 'reservationId', type: 'string', required: true, description: 'Reservation' },
          { name: 'requestedTime', type: 'string', required: true, format: 'time' },
          { name: 'conversationId', type: 'string', required: true },
        ],
        note: 'Added requestedTime format check',
      });
      expect(v2.currentVersion).toBe(2);
      expect(v2.current.jsonSchema.properties.requestedTime).toMatchObject({
        pattern: '^([01]\\d|2[0-3]):[0-5]\\d$',
      });
      const versions = await listContractVersions(owner, acme.workspaceId, c.id);
      expect(versions.map((v) => [v.version, v.note])).toEqual([
        [2, 'Added requestedTime format check'],
        [1, 'First version'],
      ]);
      expect((await getContractVersion(owner, acme.workspaceId, c.id, 1)).schemaHash).toBe(
        c.current.schemaHash,
      );
      await expect(getContractVersion(owner, acme.workspaceId, c.id, 3)).rejects.toThrow(
        new NotFound(CONTRACT_COPY.versionNotFound),
      );

      await expect(
        publishContractVersion(owner, acme.workspaceId, c.id, {
          expectedVersion: 1,
          title: 'Stale',
          fields: [{ name: 'a', type: 'string' }],
          note: 'From an old tab',
        }),
      ).rejects.toThrow(new Conflict(CONTRACT_COPY.versionConflict(2)));
      await expect(
        publishContractVersion(owner, acme.workspaceId, c.id, {
          expectedVersion: 2,
          title: v2.title,
          description: v2.description,
          fields: v2.current.fields,
          note: 'Nothing really',
        }),
      ).rejects.toThrow(new Conflict(CONTRACT_COPY.nothingToPublish(2)));

      const ledger = await ledgerOf(acme);
      expect(ledger.filter((e) => e.subject.id === c.id).map((e) => e.summary)).toEqual([
        `${c.name} v1 created`,
        `${c.name} v2 published`,
      ]);
    });

    it('needs confirmation to lower a high-risk contract, and records before and after', async () => {
      const owner = actorOf(acme);
      const c = await createContract(
        owner,
        acme.workspaceId,
        checkinInput({ risk: 'high', approvalPolicy: 'Always' }),
      );
      const next = {
        expectedVersion: 1,
        title: c.title,
        description: c.description,
        fields: c.current.fields,
        risk: 'medium' as const,
        note: 'Lower the tier',
      };
      await expect(publishContractVersion(owner, acme.workspaceId, c.id, next)).rejects.toThrow(
        CONTRACT_COPY.confirmRiskDowngrade,
      );
      const lowered = await publishContractVersion(owner, acme.workspaceId, c.id, {
        ...next,
        confirmRiskDowngrade: true,
      });
      expect(lowered).toMatchObject({ risk: 'medium', currentVersion: 2 });
      const ledger = await ledgerOf(acme);
      expect(ledger.at(-1)?.payload).toMatchObject({
        risk: 'medium',
        before: { risk: 'high', approvalPolicy: 'Always' },
      });
    });
  });

  describe('deprecate and reactivate', () => {
    it('toggles the status with ledger entries and refuses repeats and new versions', async () => {
      const owner = actorOf(acme);
      const c = await createContract(owner, acme.workspaceId, checkinInput());
      expect((await deprecateContract(owner, acme.workspaceId, c.id)).status).toBe('deprecated');
      await expect(deprecateContract(owner, acme.workspaceId, c.id)).rejects.toThrow(
        new Conflict(CONTRACT_COPY.alreadyDeprecated),
      );
      await expect(
        publishContractVersion(owner, acme.workspaceId, c.id, {
          expectedVersion: 1,
          title: 'Changed',
          fields: [{ name: 'x', type: 'string' }],
          note: 'While deprecated',
        }),
      ).rejects.toThrow(new Conflict(CONTRACT_COPY.deprecated));
      await expect(
        grantContractToAgent(owner, acme.workspaceId, c.id, newId('ag')),
      ).rejects.toThrow(new Conflict(CONTRACT_COPY.deprecated));
      expect((await reactivateContract(owner, acme.workspaceId, c.id)).status).toBe('active');
      await expect(reactivateContract(owner, acme.workspaceId, c.id)).rejects.toThrow(
        new Conflict(CONTRACT_COPY.notDeprecated),
      );
      const summaries = (await ledgerOf(acme))
        .filter((e) => e.subject.id === c.id)
        .map((e) => e.summary);
      expect(summaries).toEqual([
        `${c.name} v1 created`,
        `${c.name} deprecated`,
        `${c.name} reactivated`,
      ]);
      await expect(
        deprecateContract(actorOf(acme, 'viewer'), acme.workspaceId, c.id),
      ).rejects.toBeInstanceOf(Forbidden);
    });
  });

  describe('agent grants through the gateway', () => {
    it('accepts a granted agent, blocks an ungranted one, and blocks again after revoke', async () => {
      const owner = actorOf(acme);
      const c = await createContract(owner, acme.workspaceId, checkinInput());
      const guest = await newAgent(acme);
      const ops = newId('ag');
      const data = { reservationId: 'AA-24811', requestedTime: '11:00' };

      const granted = await grantContractToAgent(owner, acme.workspaceId, c.id, guest);
      expect(granted.agentIds).toEqual([guest]);
      await expect(grantContractToAgent(owner, acme.workspaceId, c.id, guest)).rejects.toThrow(
        new Conflict(CONTRACT_COPY.alreadyGranted),
      );

      const deps = { clock, router: noRouting };
      const ok = await publish(owner.tenant, agentCall(acme, guest, c.name, data), deps);
      expect(ok.accepted).toBe(true);
      expect(ok.event).toMatchObject({ contractId: c.id, contractVersion: 1 });

      const denied = await publish(owner.tenant, agentCall(acme, ops, c.name, data), deps);
      expect(denied.accepted).toBe(false);
      expect(denied.event.reason).toBe(
        `Permission denied: Guest Experience is not granted ${c.name}`,
      );

      await revokeContractFromAgent(owner, acme.workspaceId, c.id, guest);
      await expect(revokeContractFromAgent(owner, acme.workspaceId, c.id, guest)).rejects.toThrow(
        new Conflict(CONTRACT_COPY.notGranted),
      );
      const afterRevoke = await publish(owner.tenant, agentCall(acme, guest, c.name, data), deps);
      expect(afterRevoke.accepted).toBe(false);

      const access = (await ledgerOf(acme)).filter(
        (e) => e.type === 'contract.access' && e.subject.id === c.id,
      );
      expect(access.map((e) => e.summary)).toEqual([
        `${c.name} granted to an agent`,
        `${c.name} revoked from an agent`,
      ]);
      expect(access[0]?.payload).toMatchObject({
        grantee: { kind: 'agent', id: guest },
        granted: true,
      });
    });

    it('grants only agents that exist and are not deleted (D-120)', async () => {
      const owner = actorOf(acme);
      const c = await createContract(owner, acme.workspaceId, checkinInput());
      await expect(
        grantContractToAgent(owner, acme.workspaceId, c.id, newId('ag')),
      ).rejects.toThrow(new NotFound(CONTRACT_COPY.agentInvalid));
    });

    it('needs confirmation to grant a high-risk contract (FR-32)', async () => {
      const owner = actorOf(acme);
      const c = await createContract(
        owner,
        acme.workspaceId,
        checkinInput({ risk: 'high', approvalPolicy: 'Always, by Finance' }),
      );
      const agent = await newAgent(acme);
      await expect(grantContractToAgent(owner, acme.workspaceId, c.id, agent)).rejects.toThrow(
        CONTRACT_COPY.confirmHighRisk,
      );
      expect((await getContract(owner, acme.workspaceId, c.id)).agentIds).toEqual([]);
      const granted = await grantContractToAgent(owner, acme.workspaceId, c.id, agent, {
        confirmHighRisk: true,
      });
      expect(granted.agentIds).toEqual([agent]);
      expect((await ledgerOf(acme)).at(-1)?.payload).toMatchObject({ confirmedHighRisk: true });
    });

    it('keeps an earlier version valid for a pinned caller after a new version', async () => {
      const owner = actorOf(acme);
      const c = await createContract(owner, acme.workspaceId, checkinInput());
      const agent = await newAgent(acme);
      await grantContractToAgent(owner, acme.workspaceId, c.id, agent);
      await publishContractVersion(owner, acme.workspaceId, c.id, {
        expectedVersion: 1,
        title: c.title,
        description: c.description,
        fields: [...c.current.fields, { name: 'conversationId', type: 'string', required: true }],
        note: 'Added conversationId so replies thread',
      });
      const v1Data = { reservationId: 'AA-1', requestedTime: '10:00' };
      const deps = { clock, router: noRouting };
      const live = await publish(owner.tenant, agentCall(acme, agent, c.name, v1Data), deps);
      expect(live.event.reason).toBe('Schema validation failed: conversationId is required');
      const pinned = await publish(
        owner.tenant,
        agentCall(acme, agent, c.name, v1Data, { contractVersion: 1 }),
        deps,
      );
      expect(pinned.accepted).toBe(true);
      expect(pinned.event.contractVersion).toBe(1);
    });
  });

  describe('list and object fields (D-221)', () => {
    it('stores nested fields, and the gateway checks lists and objects by path', async () => {
      const owner = actorOf(acme);
      const fields = [
        { name: 'reservationId', type: 'string' as const, required: true },
        {
          name: 'statuses',
          type: 'list' as const,
          required: true,
          items: { type: 'enum' as const, options: ['open', 'closed'] },
        },
        {
          name: 'guest',
          type: 'object' as const,
          fields: [{ name: 'name', type: 'string' as const, required: true }],
        },
        {
          name: 'rooms',
          type: 'list' as const,
          items: { type: 'object' as const, fields: [{ name: 'beds', type: 'number' as const }] },
        },
        { name: 'meta', type: 'object' as const },
      ];
      const c = await createContract(owner, acme.workspaceId, checkinInput({ fields }));
      const stored = await getContract(owner, acme.workspaceId, c.id);
      expect(stored.current.fields).toEqual([
        { name: 'reservationId', type: 'string', required: true, description: '' },
        {
          name: 'statuses',
          type: 'list',
          required: true,
          description: '',
          items: { type: 'enum', options: ['open', 'closed'] },
        },
        {
          name: 'guest',
          type: 'object',
          required: false,
          description: '',
          fields: [{ name: 'name', type: 'string', required: true, description: '' }],
        },
        {
          name: 'rooms',
          type: 'list',
          required: false,
          description: '',
          items: {
            type: 'object',
            fields: [{ name: 'beds', type: 'number', required: false, description: '' }],
          },
        },
        { name: 'meta', type: 'object', required: false, description: '' },
      ]);
      const agent = await newAgent(acme);
      await grantContractToAgent(owner, acme.workspaceId, c.id, agent);
      const deps = { clock, router: noRouting };
      const ok = await publish(
        owner.tenant,
        agentCall(acme, agent, c.name, {
          reservationId: 'AA-1',
          statuses: ['open'],
          guest: { name: 'Sam' },
          rooms: [{ beds: 2 }],
          meta: { source: 'crm' },
        }),
        deps,
      );
      expect(ok.accepted).toBe(true);
      const refused = async (data: Record<string, unknown>) =>
        (await publish(owner.tenant, agentCall(acme, agent, c.name, data), deps)).event.reason;
      expect(await refused({ reservationId: 'AA-2', statuses: 'open' })).toBe(
        'Schema validation failed: statuses must be a list',
      );
      expect(await refused({ reservationId: 'AA-3', statuses: [], guest: {} })).toBe(
        'Schema validation failed: guest.name is required',
      );
      expect(await refused({ reservationId: 'AA-4', statuses: [], rooms: [{ beds: 'two' }] })).toBe(
        'Schema validation failed: rooms[0].beds must be a number',
      );
    });
  });

  describe('API key grants (D-41)', () => {
    it('restricts, grants and refuses the last contract, through the gateway too', async () => {
      const owner = actorOf(acme);
      const low = await createContract(owner, acme.workspaceId, checkinInput());
      const high = await createContract(
        owner,
        acme.workspaceId,
        checkinInput({ risk: 'high', approvalPolicy: 'Always' }),
      );
      const { key } = await createApiKey(owner, acme.workspaceId, {
        name: 'Booking engine',
        scopes: ['contracts:call'],
      });
      await expect(grantContractToApiKey(owner, acme.workspaceId, low.id, key.id)).rejects.toThrow(
        new Conflict(CONTRACT_COPY.keyAllContracts),
      );

      // Revoking from an all-contracts key restricts it to every other active contract.
      const restricted = await revokeContractFromApiKey(owner, acme.workspaceId, high.id, key.id);
      expect(restricted.contractNames).toContain(low.name);
      expect(restricted.contractNames).not.toContain(high.name);

      const deps = { clock, router: noRouting };
      const call = (name: string): PublishInput => ({
        workspaceId: acme.workspaceId,
        name,
        data: { reservationId: 'AA-1', requestedTime: '10:00' },
        source: { kind: 'api', id: key.id, label: `API key ${key.prefix}` },
        principal: {
          kind: 'api_key',
          keyId: key.id as ApiKeyId,
          workspaceId: acme.workspaceId,
          via: 'api',
        },
      });
      expect((await publish(owner.tenant, call(low.name), deps)).accepted).toBe(true);
      expect((await publish(owner.tenant, call(high.name), deps)).event.reason).toBe(
        `Permission denied: This API key may not call ${high.name}`,
      );

      await expect(grantContractToApiKey(owner, acme.workspaceId, high.id, key.id)).rejects.toThrow(
        CONTRACT_COPY.confirmHighRisk,
      );
      const regranted = await grantContractToApiKey(owner, acme.workspaceId, high.id, key.id, {
        confirmHighRisk: true,
      });
      expect(regranted.contractNames).toContain(high.name);
      expect((await publish(owner.tenant, call(high.name), deps)).accepted).toBe(true);

      const entry = (await ledgerOf(acme)).filter((e) => e.type === 'contract.access').at(-1);
      expect(entry).toMatchObject({
        type: 'contract.access',
        summary: `${high.name} granted to API key ${key.prefix}`,
        payload: { grantee: { kind: 'api_key', id: key.id, prefix: key.prefix }, granted: true },
      });

      // Builders manage agent grants but not what keys may do.
      await expect(
        revokeContractFromApiKey(actorOf(acme, 'builder'), acme.workspaceId, low.id, key.id),
      ).rejects.toBeInstanceOf(Forbidden);
    });

    it('refuses to remove the only contract a key can call', async () => {
      const owner = actorOf(bravo);
      const only = await createContract(owner, bravo.workspaceId, checkinInput());
      const { key } = await createApiKey(owner, bravo.workspaceId, {
        name: 'Single purpose',
        scopes: ['contracts:call'],
      });
      // Every other contract in bravo goes first, leaving `only`.
      for (const c of await listContracts(owner, bravo.workspaceId)) {
        if (c.id !== only.id)
          await revokeContractFromApiKey(owner, bravo.workspaceId, c.id, key.id);
      }
      await expect(
        revokeContractFromApiKey(owner, bravo.workspaceId, only.id, key.id),
      ).rejects.toThrow(new Conflict(CONTRACT_COPY.keyLastContract));
    });
  });

  describe('tenant isolation', () => {
    it('never shows or changes another tenant’s contract', async () => {
      const c = await createContract(actorOf(acme), acme.workspaceId, checkinInput());
      // Bravo's actor cannot name acme's workspace, and acme's contract ID is unknown in bravo's.
      await expect(getContract(actorOf(bravo), acme.workspaceId, c.id)).rejects.toBeInstanceOf(
        NotFound,
      );
      await expect(getContract(actorOf(bravo), bravo.workspaceId, c.id)).rejects.toThrow(
        new NotFound(CONTRACT_COPY.notFound),
      );
      await expect(
        grantContractToAgent(actorOf(bravo), bravo.workspaceId, c.id, newId('ag')),
      ).rejects.toThrow(new NotFound(CONTRACT_COPY.notFound));
      await expect(
        deprecateContract(actorOf(bravo), bravo.workspaceId, c.id),
      ).rejects.toBeInstanceOf(NotFound);
      const listed = await listContracts(actorOf(bravo), bravo.workspaceId);
      expect(listed.map((x) => x.id)).not.toContain(c.id);
      expect((await getContract(actorOf(acme), acme.workspaceId, c.id)).status).toBe('active');
    });
  });

  describe('seedSampleContracts', () => {
    it('creates the prototype contracts with their history, once', async () => {
      const dk = await signUp('Nordly Apartments');
      const owner = actorOf(dk);
      const ws = dk.workspaceId as WorkspaceId;
      const seeded = await seedSampleContracts(owner, ws, 'arvel');
      expect(seeded.map((s) => [s.key, s.version, s.created])).toEqual([
        ['checkin', 3, true],
        ['issue', 2, true],
        ['refund', 1, true],
        ['amend', 1, true],
      ]);
      const again = await seedSampleContracts(owner, ws, 'arvel');
      expect(again.every((s) => !s.created)).toBe(true);
      const checkin = seeded.find((s) => s.key === 'checkin');
      if (!checkin) throw new Error('missing');
      const versions = await listContractVersions(owner, ws, checkin.contractId);
      expect(versions.map((v) => v.note)).toEqual([
        'Added requestedTime format check',
        'Added conversationId so replies thread',
        'First version',
      ]);
      const list = await listContracts(owner, ws);
      expect(list.map((c) => [c.name, c.risk])).toEqual([
        ['billing.refund.request', 'high'],
        ['booking.amend', 'high'],
        ['guest.checkin.early_request', 'medium'],
        ['guest.issue.report', 'low'],
      ]);
      // The builder catalog reads each live version's fields in the same query (D-197).
      const withFields = await listContracts(owner, ws, { withFields: true });
      expect(withFields.map((c) => c.name)).toEqual(list.map((c) => c.name));
      const detail = await getContract(owner, ws, checkin.contractId);
      expect(withFields.find((c) => c.id === checkin.contractId)?.fields).toEqual(
        detail.current.fields,
      );
      expect(SAMPLE_CONTRACTS).toHaveLength(6);
      // D-93: the send dialog's datalist offers the active contracts.
      const names = await listEventNames({ ...owner, workspace: { id: ws } });
      expect(names).toEqual([
        'billing.refund.request',
        'booking.amend',
        'guest.checkin.early_request',
        'guest.issue.report',
      ]);
      const result = await verify(owner.tenant, ws, { record: false });
      expect(result.ok).toBe(true);
    });
  });
});
