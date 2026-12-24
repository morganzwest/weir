// The Contracts list and Contract page read model against the real migrations and roles (BUILD_PLAN
// T3.2; SPEC FR-30..33, SEC-01; D-41, D-115, D-119): list rows with grants, flows and 24-hour
// counts, the page's versions with publisher names, API key access, the approval tier, recent
// calls with key fields, role checks and tenant isolation.

import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  runMigrations,
  type WorkspaceId,
} from '@weir/db';
import { noRouting, type PublishInput, publish } from '@weir/gateway';
import { blankFlowDraft, Forbidden, NotFound, signUpSchema } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../agents/manage';
import { type ApiKeyManager, createApiKey } from '../api-keys/manage';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { ContractActor } from './access';
import {
  createContract,
  grantContractToAgent,
  grantContractToApiKey,
  publishContractVersion,
  revokeContractFromApiKey,
} from './manage';
import { getContractPage, listContractCalls, listContractRows } from './page';

const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';
const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const now = () => clock.now();

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@contract-page.example`,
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

function humanCall(
  created: SignUpCreated,
  name: string,
  data: Record<string, unknown>,
  patch: Partial<PublishInput> = {},
): PublishInput {
  return {
    workspaceId: created.workspaceId as WorkspaceId,
    name,
    data,
    source: { kind: 'human', id: created.userId, label: ACTOR_LABEL },
    principal: { kind: 'session', userId: created.userId },
    ...patch,
  } as PublishInput;
}

describe('contract pages read model (T3.2)', () => {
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

  it('lists rows with agents, the flow it starts and its calls in the last 24 hours', async () => {
    const owner = actorOf(acme);
    const ws = acme.workspaceId;
    const refund = await createContract(owner, ws, {
      name: 'billing.refund.request',
      title: 'Request a refund',
      risk: 'medium',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    const quiet = await createContract(owner, ws, {
      name: 'booking.amend',
      title: 'Amend a booking',
      fields: [{ name: 'reservationId', type: 'string', required: true }],
    });
    const agent = (
      await createAgent(
        owner,
        ws,
        { name: 'Revenue and Billing', provider: 'anthropic', model: 'claude-haiku-5-5' },
        { requireConnectedProvider: false },
      )
    ).id as AgentId;
    await grantContractToAgent(owner, ws, refund.id, agent);

    const draft = blankFlowDraft({ kind: 'contract', name: refund.name, contractId: refund.id });
    const flow = await createFlow(owner, ws, {
      name: 'Refund approval',
      draft: {
        ...draft,
        nodes: [
          ...draft.nodes,
          {
            id: 'n2',
            type: 'emit',
            name: 'Tell finance',
            x: 400,
            y: 180,
            cfg: { event: 'finance.refund.raised', data: { id: '{{ event.data.reservationId }}' } },
          },
        ],
        edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
      },
    });
    await publishFlow(owner, ws, flow.id, { expectedRevision: 1, note: 'First' });

    const deps = { clock, router: noRouting };
    await publish(owner.tenant, humanCall(acme, refund.name, { reservationId: 'AA-1' }), deps);
    await publish(owner.tenant, humanCall(acme, refund.name, { wrong: true }), deps);
    // Older than 24 hours and test calls are not counted.
    clock.set('2026-12-04T08:59:00.000Z');
    await publish(owner.tenant, humanCall(acme, refund.name, { reservationId: 'AA-0' }), deps);
    clock.set('2026-12-05T10:00:00.000Z');
    await publish(
      owner.tenant,
      humanCall(acme, refund.name, { reservationId: 'AA-T' }, { test: true }),
      deps,
    );

    const rows = await listContractRows(actorOf(acme, 'viewer'), ws, { now });
    expect(rows.map((r) => r.name)).toEqual(['billing.refund.request', 'booking.amend']);
    const [refundRow, quietRow] = rows;
    expect(refundRow).toMatchObject({
      agents: [{ id: agent, name: 'Revenue and Billing' }],
      flows: [{ id: flow.id, name: 'Refund approval', version: 1 }],
      calls24h: 2,
      blocked24h: 1,
    });
    expect(quietRow).toMatchObject({ id: quiet.id, agents: [], flows: [], calls24h: 0 });
  });

  it('shows the newest calls with their key fields and status', async () => {
    const owner = actorOf(acme);
    const [row] = await listContractRows(owner, acme.workspaceId, { now });
    if (!row) throw new Error('missing contract');
    const calls = await listContractCalls(actorOf(acme, 'viewer'), acme.workspaceId, row.id);
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ test: true, keyFields: 'reservationId=AA-T' });
    const blocked = calls.find((c) => c.status === 'blocked');
    expect(blocked).toMatchObject({ keyFields: 'wrong=true', source: { kind: 'human' } });
    expect(blocked?.reason).toMatch(/^Schema validation failed/);
  });

  it('gives the page its versions with names, API key access and the approval tier', async () => {
    const owner = actorOf(acme);
    const ws = acme.workspaceId;
    const c = await createContract(owner, ws, {
      name: 'guest.issue.report',
      title: 'Report a fault',
      risk: 'high',
      fields: [{ name: 'unit', type: 'string', required: true }],
    });
    await publishContractVersion(owner, ws, c.id, {
      expectedVersion: 1,
      title: 'Report a fault in an apartment',
      fields: [{ name: 'unit', type: 'string', required: true }],
      note: 'Clearer title',
    });
    const all = await createApiKey(owner, ws, {
      name: 'Every contract',
      scopes: ['contracts:call'],
      expiresInDays: 90,
    });
    const listed = await createApiKey(owner, ws, {
      name: 'Listed only',
      scopes: ['contracts:call'],
      expiresInDays: 90,
    });
    await createApiKey(owner, ws, {
      name: 'Events only',
      scopes: ['events:write'],
      expiresInDays: 90,
    });
    // Restrict "Listed only" to every other contract, then grant this one back.
    await revokeContractFromApiKey(owner, ws, c.id, listed.key.id);

    let page = await getContractPage(actorOf(acme, 'viewer'), ws, c.id, { now });
    expect(page.contract.currentVersion).toBe(2);
    expect(page.versions.map((v) => [v.version, v.note, v.publishedByName])).toEqual([
      [2, 'Clearer title', ACTOR_LABEL],
      [1, 'First version', ACTOR_LABEL],
    ]);
    expect(page.approvalTier).toBe('high');
    // Every agent of the workspace, with its model; none is granted this contract (D-120).
    expect(page.agents).toEqual([
      {
        id: expect.any(String),
        name: 'Revenue and Billing',
        model: 'claude-haiku-5-5',
        granted: false,
      },
    ]);
    expect(page.apiKeys.map((k) => [k.name, k.allContracts, k.granted])).toEqual([
      ['Every contract', true, true],
      ['Listed only', false, false],
    ]);

    await grantContractToApiKey(owner, ws, c.id, listed.key.id, { confirmHighRisk: true });
    page = await getContractPage(owner, ws, c.id, { now });
    expect(page.apiKeys.find((k) => k.id === listed.key.id)?.granted).toBe(true);
    expect(page.apiKeys.find((k) => k.id === all.key.id)?.granted).toBe(true);
  });

  it('keeps other tenants out and checks roles', async () => {
    const [row] = await listContractRows(actorOf(acme), acme.workspaceId, { now });
    if (!row) throw new Error('missing contract');
    await expect(getContractPage(actorOf(bravo), bravo.workspaceId, row.id)).rejects.toBeInstanceOf(
      NotFound,
    );
    await expect(
      getContractPage(actorOf(bravo), acme.workspaceId as WorkspaceId, row.id),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      listContractCalls(actorOf(bravo), bravo.workspaceId, row.id),
    ).rejects.toBeInstanceOf(NotFound);
    expect(await listContractRows(actorOf(bravo), bravo.workspaceId)).toEqual([]);
    await expect(
      getContractPage(actorOf(acme), acme.workspaceId, 'ctr_nope'),
    ).rejects.toBeInstanceOf(NotFound);
    await expect(
      listContractRows(actorOf(acme, 'nobody'), acme.workspaceId),
    ).rejects.toBeInstanceOf(Forbidden);
  });
});
