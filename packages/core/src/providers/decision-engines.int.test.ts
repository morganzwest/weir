// Decision engines against the real migrations and roles (D-307, D-309): set up Jev with an API
// key tested before saving (a fake Jev client), sealed by the vault, rotate it and change the
// model, the backfilled row without a key, Ask Jev created and deprecated in every workspace, turn
// off with their ledger entries, turning off pausing every active Jev, creating, duplicating and
// activating a Jev refused while Jev is off, role checks and tenant isolation.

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
  Conflict,
  DECISION_ENGINE_COPY,
  DECISION_ENGINE_DESCRIPTIONS,
  Forbidden,
  JEV_ASK_CONTRACT_NAME,
  ProviderError,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentActor } from '../agents/access';
import { duplicateAgent } from '../agents/duplicate';
import { activateJev, createJev, getJev, pauseJev } from '../agents/jev';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  type DecisionEngineKeyDeps,
  enabledDecisionEngines,
  listDecisionEngineModels,
  listDecisionEngines,
  rotateDecisionEngineKey,
  setDecisionEngineModel,
  setUpDecisionEngine,
  turnOffDecisionEngine,
} from './decision-engines';

const { ledgerEntries, decisionEngines, contracts } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
  keys: orgDataKeyStore(),
});
const KEY = 'tsk_live_PLAINTEXT_secret_a1b2';
const ROTATED = 'tsk_live_ROTATED_secret_9z8y';
const MODELS = [
  { name: 'jev-latest', description: null, releaseDate: null },
  { name: 'jev-1.14.0', description: null, releaseDate: '2026-11-01' },
];
const tested: string[] = [];
/** A fake Jev: keys with `refused` are refused (401); `down` cannot be reached. */
const deps: DecisionEngineKeyDeps = {
  vault,
  jev: {
    async listModels(apiKey) {
      tested.push(apiKey);
      if (apiKey.includes('refused')) throw Object.assign(new Error('401'), { kind: 'auth' });
      if (apiKey.includes('down')) throw Object.assign(new Error('503'), { kind: 'unavailable' });
      return MODELS;
    },
  },
};
const setUp = (actor: AgentActor, engine: unknown = 'jev', apiKey = KEY) =>
  setUpDecisionEngine(actor, { engine, apiKey }, deps);
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const NOT_SET_UP = DECISION_ENGINE_COPY.notSetUp('Jev');

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@engines.example`,
      password: 'correct horse battery staple',
      organisationName: `Engines ${counter}`,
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
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  },
  role,
});

async function engineLedger(created: SignUpCreated) {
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
  return rows.filter((r) => r.type.startsWith('decision_engine.'));
}

describe('decision engines (D-307)', () => {
  it('lists Jev as not set up, sets it up once and writes decision_engine.enabled', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    expect(await listDecisionEngines(owner.tenant)).toEqual([
      {
        engine: 'jev',
        label: 'Jev',
        description: DECISION_ENGINE_DESCRIPTIONS.jev,
        status: 'not_set_up',
        enabledAt: null,
        keyHint: null,
        model: null,
        agents: 0,
        activeAgents: 0,
      },
    ]);
    expect(await enabledDecisionEngines(owner.tenant)).toEqual([]);

    const summary = await setUp(owner);
    expect(summary).toMatchObject({
      engine: 'jev',
      status: 'set_up',
      agents: 0,
      keyHint: '…a1b2',
      model: 'jev-latest',
    });
    expect(JSON.stringify(summary)).not.toContain(KEY);
    expect(summary.enabledAt).toMatch(/Z$/);
    expect(await enabledDecisionEngines(owner.tenant)).toEqual(['jev']);
    await expect(setUp(owner)).rejects.toThrow(new Conflict('Jev is already set up.'));
    expect(await engineLedger(created)).toEqual([
      {
        type: 'decision_engine.enabled',
        summary: 'Jev set up',
        subject: { kind: 'decision_engine', id: 'jev' },
        payload: { engine: 'jev', model: 'jev-latest' },
      },
    ]);
    // Sealed by the vault for decision_engine:jev; the stored text is not the key.
    const [row] = await withTenant(owner.tenant, (tx) =>
      tx.select().from(decisionEngines).where(eq(decisionEngines.orgId, created.orgId)),
    );
    expect(row?.encryptedKey).not.toContain(KEY);
    expect(
      await vault.decrypt(
        { orgId: created.orgId, purpose: 'decision_engine:jev' },
        row?.encryptedKey ?? '',
      ),
    ).toBe(KEY);
    // Ask Jev exists in the workspace, low risk, no approval.
    const [ask] = await withTenant(owner.tenant, (tx) =>
      tx
        .select({
          status: contracts.status,
          risk: contracts.risk,
          policy: contracts.approvalPolicy,
        })
        .from(contracts)
        .where(
          and(
            eq(contracts.workspaceId, created.workspaceId),
            eq(contracts.name, JEV_ASK_CONTRACT_NAME),
          ),
        ),
    );
    expect(ask).toEqual({ status: 'active', risk: 'low', policy: 'None' });
    expect((await verify(owner.tenant, created.workspaceId, { record: false })).ok).toBe(true);
  });

  it('refuses to create, duplicate or activate a Jev while Jev is off', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    await expect(createJev(owner, ws, { name: 'Front desk rules' })).rejects.toThrow(
      new Conflict(NOT_SET_UP),
    );

    await setUp(owner);
    const jev = await createJev(owner, ws, { name: 'Front desk rules' });
    await pauseJev(owner, ws, jev.id);
    await turnOffDecisionEngine(owner, 'jev');

    await expect(activateJev(owner, ws, jev.id)).rejects.toThrow(new Conflict(NOT_SET_UP));
    await expect(
      duplicateAgent(owner, ws, jev.id, {
        name: 'Copy of Front desk rules',
        copyKnowledge: false,
        copyContracts: false,
        copySubscriptions: false,
      }),
    ).rejects.toThrow(new Conflict(NOT_SET_UP));
    // Ask Jev is deprecated while Jev is off.
    const [ask] = await withTenant(owner.tenant, (tx) =>
      tx
        .select({ status: contracts.status })
        .from(contracts)
        .where(and(eq(contracts.workspaceId, ws), eq(contracts.name, JEV_ASK_CONTRACT_NAME))),
    );
    expect(ask?.status).toBe('deprecated');
    // Its page still reads, and pausing again is the usual conflict.
    expect((await getJev(owner, ws, jev.id)).status).toBe('paused');

    await setUp(owner);
    expect((await activateJev(owner, ws, jev.id)).status).toBe('active');
  });

  it('pauses every active Jev when turned off and records their IDs', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    const ws = created.workspaceId;
    await setUp(owner);
    const front = await createJev(owner, ws, { name: 'Front desk rules' });
    const parking = await createJev(owner, ws, { name: 'Answers parking' });
    const quiet = await createJev(owner, ws, { name: 'Quiet hours' });
    await pauseJev(owner, ws, quiet.id);
    expect(await listDecisionEngines(owner.tenant)).toMatchObject([
      { engine: 'jev', status: 'set_up', agents: 3, activeAgents: 2 },
    ]);

    const off = await turnOffDecisionEngine(owner, 'jev');
    expect(off).toEqual({
      engine: 'jev',
      agentsPaused: [
        { id: parking.id, name: 'Answers parking' },
        { id: front.id, name: 'Front desk rules' },
      ],
    });
    for (const id of [front.id, parking.id, quiet.id]) {
      expect((await getJev(owner, ws, id)).status).toBe('paused');
    }
    expect(await listDecisionEngines(owner.tenant)).toMatchObject([
      { engine: 'jev', status: 'not_set_up', enabledAt: null, agents: 3, activeAgents: 0 },
    ]);
    await expect(turnOffDecisionEngine(owner, 'jev')).rejects.toThrow(
      new Conflict('Jev is not set up.'),
    );
    const ledger = await engineLedger(created);
    expect(ledger.map((l) => [l.type, l.summary])).toEqual([
      ['decision_engine.enabled', 'Jev set up'],
      ['decision_engine.disabled', 'Jev turned off'],
    ]);
    expect(ledger[1]?.payload).toEqual({ engine: 'jev', agentsPaused: [parking.id, front.id] });
    expect((await verify(owner.tenant, created.workspaceId, { record: false })).ok).toBe(true);
  });

  it('needs providers:manage to change, any member to read, and a known engine', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    for (const role of ['builder', 'approver', 'viewer']) {
      const member = actorOf(created, role);
      await expect(setUp(member)).rejects.toBeInstanceOf(Forbidden);
      await expect(
        rotateDecisionEngineKey(member, { engine: 'jev', apiKey: ROTATED }, deps),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(
        setDecisionEngineModel(member, { engine: 'jev', model: 'jev-preview' }),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(turnOffDecisionEngine(member, 'jev')).rejects.toBeInstanceOf(Forbidden);
      expect(await listDecisionEngines(member.tenant)).toMatchObject([{ status: 'not_set_up' }]);
    }
    expect((await setUp(actorOf(created, 'admin'))).status).toBe('set_up');
    for (const engine of ['anthropic', 'JEV', '', null]) {
      await expect(setUp(owner, engine)).rejects.toBeInstanceOf(ValidationFailed);
    }
    expect(await engineLedger(created)).toHaveLength(1);
  });

  it('D-309: tests the key before saving, rotates it, changes the model and lists models', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    await expect(setUp(owner, 'jev', 'tsk_live_refused_0000')).rejects.toThrow(
      new ProviderError(DECISION_ENGINE_COPY.keyRefused('Jev')),
    );
    await expect(setUp(owner, 'jev', 'tsk_live_down_00000')).rejects.toThrow(
      new ProviderError(DECISION_ENGINE_COPY.keyTestFailed('Jev')),
    );
    // A pinned model must be one the key offers.
    await expect(
      setUpDecisionEngine(owner, { engine: 'jev', apiKey: KEY, model: 'jev-9.9.9' }, deps),
    ).rejects.toBeInstanceOf(ValidationFailed);
    expect(await listDecisionEngines(owner.tenant)).toMatchObject([{ status: 'not_set_up' }]);
    expect(await engineLedger(created)).toEqual([]);
    await expect(
      rotateDecisionEngineKey(owner, { engine: 'jev', apiKey: ROTATED }, deps),
    ).rejects.toBeInstanceOf(Conflict);

    await setUpDecisionEngine(owner, { engine: 'jev', apiKey: KEY, model: 'jev-1.14.0' }, deps);
    const rotated = await rotateDecisionEngineKey(owner, { engine: 'jev', apiKey: ROTATED }, deps);
    expect(rotated).toMatchObject({ keyHint: '…9z8y', model: 'jev-1.14.0' });
    expect(tested.at(-1)).toBe(ROTATED);
    await expect(
      rotateDecisionEngineKey(owner, { engine: 'jev', apiKey: 'tsk_live_refused_1111' }, deps),
    ).rejects.toBeInstanceOf(ProviderError);
    expect((await listDecisionEngines(owner.tenant))[0]?.keyHint).toBe('…9z8y');

    expect(
      (await setDecisionEngineModel(owner, { engine: 'jev', model: 'jev-preview' })).model,
    ).toBe('jev-preview');
    // The same model again writes nothing.
    await setDecisionEngineModel(owner, { engine: 'jev', model: 'jev-preview' });
    await expect(
      setDecisionEngineModel(owner, { engine: 'jev', model: 'gpt-5' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    expect((await listDecisionEngineModels(owner, 'jev', deps)).models).toEqual(MODELS);
    // The models were listed with the stored (rotated) key.
    expect(tested.at(-1)).toBe(ROTATED);

    const ledger = await engineLedger(created);
    expect(ledger.map((l) => [l.type, l.summary])).toEqual([
      ['decision_engine.enabled', 'Jev set up'],
      ['decision_engine.key_set', 'Jev API key rotated'],
      ['decision_engine.updated', 'Jev model changed'],
    ]);
    expect(ledger[1]?.payload).toEqual({ engine: 'jev', rotated: true });
    expect(ledger[2]?.payload).toEqual({
      engine: 'jev',
      before: { model: 'jev-1.14.0' },
      after: { model: 'jev-preview' },
    });
    // Never the key or its hint.
    const text = JSON.stringify(ledger);
    for (const secret of [KEY, ROTATED, 'a1b2', '9z8y']) expect(text).not.toContain(secret);
    expect((await verify(owner.tenant, created.workspaceId, { record: false })).ok).toBe(true);
  });

  it('D-309: a row without a key needs one; set up adds it', async () => {
    const created = await signUp();
    const owner = actorOf(created);
    // The 0059 backfill shape: a row and no key.
    await withTenant(owner.tenant, (tx) =>
      tx.insert(decisionEngines).values({ orgId: created.orgId, engine: 'jev' }),
    );
    expect(await listDecisionEngines(owner.tenant)).toMatchObject([
      { status: 'needs_key', keyHint: null, model: 'jev-latest' },
    ]);
    await expect(listDecisionEngineModels(owner, 'jev', deps)).rejects.toThrow(
      new Conflict(DECISION_ENGINE_COPY.needsKey('Jev')),
    );
    expect((await setUp(owner)).status).toBe('set_up');
    expect((await engineLedger(created)).map((l) => [l.type, l.summary, l.payload])).toEqual([
      [
        'decision_engine.key_set',
        'Jev API key added',
        { engine: 'jev', rotated: false, model: 'jev-latest' },
      ],
    ]);
  });

  it('keeps each organisation’s engines and Jevs to itself', async () => {
    const a = await signUp();
    const b = await signUp();
    const ownerA = actorOf(a);
    const ownerB = actorOf(b);
    await setUp(ownerA);
    const jev = await createJev(ownerA, a.workspaceId, { name: 'Front desk rules' });

    expect(await enabledDecisionEngines(ownerB.tenant)).toEqual([]);
    expect(await listDecisionEngines(ownerB.tenant)).toMatchObject([
      { status: 'not_set_up', agents: 0 },
    ]);
    await expect(turnOffDecisionEngine(ownerB, 'jev')).rejects.toBeInstanceOf(Conflict);
    await expect(createJev(ownerB, b.workspaceId, { name: 'Ours' })).rejects.toThrow(
      new Conflict(NOT_SET_UP),
    );
    await setUp(ownerB);
    // B cannot read A's models, rotate A's key or change A's model: B's own row is gone.
    expect((await turnOffDecisionEngine(ownerB, 'jev')).agentsPaused).toEqual([]);
    await expect(listDecisionEngineModels(ownerB, 'jev', deps)).rejects.toBeInstanceOf(Conflict);
    await expect(
      setDecisionEngineModel(ownerB, { engine: 'jev', model: 'jev-preview' }),
    ).rejects.toBeInstanceOf(Conflict);
    expect((await listDecisionEngines(ownerA.tenant))[0]?.model).toBe('jev-latest');
    // A's Jev and engine are untouched.
    expect((await getJev(ownerA, a.workspaceId, jev.id)).status).toBe('active');
    expect(await enabledDecisionEngines(ownerA.tenant)).toEqual(['jev']);
  });
});
