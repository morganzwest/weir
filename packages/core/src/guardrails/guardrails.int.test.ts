// Guardrails services against the real migrations, roles and RLS (T6.1, SPEC FR-100..104, D-95,
// D-144): save policies with `policy.updated` before and after, the FR-101 confirmation, a stale
// form, roles, the budget edit, interventions, and the runaway loop blocked at the new max.

import {
  closeDatabase,
  configureDatabase,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import {
  Conflict,
  DEFAULT_POLICY,
  Forbidden,
  type PolicySettings,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAgent } from '../agents/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  type GuardrailsActor,
  getPolicySettings,
  listInterventions,
  setAgentBudget,
  simulateRunawayLoop,
  updatePolicies,
} from './guardrails';

const { ledgerEntries, events } = schema;
const clock = createFakeClock('2026-12-06T10:00:00.000Z');

async function signUp(organisationName: string, email: string): Promise<SignUpCreated> {
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): GuardrailsActor {
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  return {
    tenant,
    workspace: { id: created.workspaceId },
    role,
    user: { id: created.userId, name: 'Morgan West' },
  };
}

async function ledgerOf(actor: GuardrailsActor, type: string) {
  return withTenant(actor.tenant, (tx) =>
    tx
      .select()
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.workspaceId, actor.workspace.id), eq(ledgerEntries.type, type)))
      .orderBy(desc(ledgerEntries.seq)),
  );
}

describe('guardrails services', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let owner: GuardrailsActor;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels', 'guardrails1@nqg.example');
    owner = actorOf(acme);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  async function save(settings: Partial<PolicySettings>, confirm?: boolean) {
    const current = await getPolicySettings(owner);
    return updatePolicies(owner, {
      expectedUpdatedAt: current.updatedAt,
      settings: { ...current.settings, ...settings },
      ...(confirm === undefined ? {} : { confirmLoopDetectOff: confirm }),
    });
  }

  it('reads the D-05 defaults with no last change', async () => {
    const snapshot = await getPolicySettings(owner);
    expect(snapshot.settings.maxHops).toBe(DEFAULT_POLICY.maxHops);
    expect(snapshot.settings.sourceRateLimit).toBe(DEFAULT_POLICY.sourceRateLimit);
    expect(snapshot.lastChange).toBeNull();
  });

  it('saves changed keys with policy.updated before and after, and nothing when unchanged', async () => {
    const result = await save({ maxHops: 5, sourceRateLimit: 120, piiFields: ['email'] });
    expect(result.changed).toEqual(['maxHops', 'sourceRateLimit', 'piiFields']);
    expect(result.policy.settings.maxHops).toBe(5);
    expect(result.policy.lastChange?.by).toBe('Morgan West');
    const [entry] = await ledgerOf(owner, 'policy.updated');
    expect(entry?.subject).toEqual({ kind: 'policy', id: acme.workspaceId });
    expect(entry?.payload).toEqual({
      before: {
        maxHops: 8,
        sourceRateLimit: 300,
        piiFields: ['name', 'guestName', 'email', 'phone'],
      },
      after: { maxHops: 5, sourceRateLimit: 120, piiFields: ['email'] },
    });
    expect(entry?.summary).not.toContain('Morgan');

    const again = await save({});
    expect(again.changed).toEqual([]);
    expect(await ledgerOf(owner, 'policy.updated')).toHaveLength(1);
  });

  it('turns the free-text personal data detector on with policy.updated before and after (D-268)', async () => {
    expect((await getPolicySettings(owner)).settings.piiDetect).toBe(false);
    const result = await save({ piiDetect: true });
    expect(result.changed).toEqual(['piiDetect']);
    expect(result.policy.settings.piiDetect).toBe(true);
    const [entry] = await ledgerOf(owner, 'policy.updated');
    expect(entry?.payload).toEqual({ before: { piiDetect: false }, after: { piiDetect: true } });
    expect(entry?.summary).toBe('Policies changed: Detect personal data in free text');
    await save({ piiDetect: false });
  });

  it('refuses out-of-range values, a stale form and other roles', async () => {
    await expect(save({ maxHops: 51 })).rejects.toBeInstanceOf(ValidationFailed);
    const current = await getPolicySettings(owner);
    await save({ maxAgents: 6 });
    await expect(
      updatePolicies(owner, {
        expectedUpdatedAt: current.updatedAt,
        settings: { ...current.settings, maxAgents: 7 },
      }),
    ).rejects.toBeInstanceOf(Conflict);
    const builder = actorOf(acme, 'builder');
    await expect(
      updatePolicies(builder, { expectedUpdatedAt: current.updatedAt, settings: current.settings }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(simulateRunawayLoop(builder, { clock })).rejects.toBeInstanceOf(Forbidden);
  });

  it('blocks a runaway loop at the new max, and lets it run with loop detection off', async () => {
    await save({ maxHops: 3 });
    const blocked = await simulateRunawayLoop(owner, { clock });
    expect(blocked).toMatchObject({
      blocked: true,
      published: 5,
      reason: 'Hop limit exceeded (4 of 3): possible loop between flows or agents',
    });
    const chain = await withTenant(owner.tenant, (tx) =>
      tx
        .select({
          hop: events.hop,
          status: events.status,
          source: events.source,
          test: events.test,
        })
        .from(events)
        .where(eq(events.correlationId, blocked.correlationId as never))
        .orderBy(events.hop),
    );
    expect(chain.map((e) => [e.hop, e.status])).toEqual([
      [0, 'accepted'],
      [1, 'accepted'],
      [2, 'accepted'],
      [3, 'accepted'],
      [4, 'blocked'],
    ]);
    expect(chain[0]?.source).toMatchObject({ kind: 'human', label: 'Morgan West (loop test)' });
    // A drill: every hop is a test event, never live traffic.
    expect(chain.every((e) => e.test)).toBe(true);

    // FR-101: turning it off needs the confirmation.
    await expect(save({ loopDetect: false })).rejects.toBeInstanceOf(ValidationFailed);
    await save({ loopDetect: false }, true);
    const ran = await simulateRunawayLoop(owner, { clock });
    expect(ran).toMatchObject({ blocked: false, reason: null, published: 5 });

    const interventions = await listInterventions(owner, { clock });
    expect(interventions.items[0]).toMatchObject({
      id: blocked.lastEventId,
      name: 'loop.test.ping',
    });
    expect(interventions.lastDay).toBe(1);
  });

  it('edits an agent budget with agent.updated before and after', async () => {
    const agent = await createAgent(
      owner,
      acme.workspaceId,
      { name: 'Guest Experience', provider: 'anthropic', model: 'claude-sonnet-5-5' },
      { requireConnectedProvider: false },
    );
    const result = await setAgentBudget(owner, agent.id, { dailyBudgetPence: 5000 });
    expect(result).toMatchObject({ dailyBudgetPence: 5000, changed: true });
    const [entry] = await ledgerOf(owner, 'agent.updated');
    expect(entry?.summary).toBe(
      `Guest Experience daily budget £${(agent.dailyBudgetPence / 100).toFixed(2)} → £50.00`,
    );
    expect(entry?.payload).toEqual({
      before: { dailyBudgetPence: agent.dailyBudgetPence },
      after: { dailyBudgetPence: 5000 },
    });
    expect((await setAgentBudget(owner, agent.id, { dailyBudgetPence: 5000 })).changed).toBe(false);
    await expect(setAgentBudget(owner, agent.id, { dailyBudgetPence: 50 })).rejects.toBeInstanceOf(
      ValidationFailed,
    );
    await expect(
      setAgentBudget(actorOf(acme, 'viewer'), agent.id, { dailyBudgetPence: 6000 }),
    ).rejects.toBeInstanceOf(Forbidden);
  });
});
