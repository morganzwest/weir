// Model provider service against the real migrations and roles (SPEC FR-48, FR-121, SEC-01,
// SEC-03, SEC-10, D-21, D-116, D-117): keys are tested through the (fake) adapter before they are
// stored, sealed under the organisation's data key, never returned by any service and never
// written to the ledger; owners and admins manage, every member lists; organisations are isolated.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  orgDataKeyStore,
  providerCredentials,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  Conflict,
  Forbidden,
  PROVIDER_COPY,
  ProviderError,
  type ProviderId,
  providerSecretPurpose,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { scriptedProviders, startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, kekKeyring, localKekProvider } from '@weir/vault';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  connectProvider,
  disconnectProvider,
  listModelProviders,
  type ProviderAgents,
  type ProviderManager,
  rotateProviderKey,
  setProviderFallback,
} from './manage';
import { rewrapDataKeys } from './rewrap';

const { ledgerEntries } = schema;
const oldKek = localKekProvider(Uint8Array.from(randomBytes(32)));
const vault = createVault(oldKek, { keys: orgDataKeyStore() });
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const KEY = 'sk-ant-api03-PLAINTEXT-secret-value-4f2c';
const ROTATED = 'sk-ant-api03-ROTATED-secret-value-9a1b';
const OPENAI_KEY = 'sk-proj-openai-PLAINTEXT-secret-1234';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `providers-owner${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName: 'Northquay Group',
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function managerOf(created: SignUpCreated, role = 'owner'): ProviderManager {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

const tenantOf = (created: SignUpCreated): TenantCtx => managerOf(created).tenant;

/** A stand-in for T3.5's agents: records calls and proves they run inside the service's transaction. */
function recordingAgents() {
  const paused: ProviderId[] = [];
  const agents: ProviderAgents = {
    async usedBy(_tx, _orgId, provider) {
      return provider === 'anthropic' ? [{ id: 'ag_concierge', name: 'Guest concierge' }] : [];
    },
    async pause(tx, _tenant, provider) {
      // Same transaction: the credential is already disconnected here.
      const [row] = await tx
        .select({ status: providerCredentials.status })
        .from(providerCredentials)
        .where(eq(providerCredentials.provider, provider));
      expect(row?.status).toBe('disconnected');
      paused.push(provider);
      return provider === 'anthropic' ? [{ id: 'ag_concierge', name: 'Guest concierge' }] : [];
    },
  };
  return { agents, paused };
}

async function ledgerOf(created: SignUpCreated) {
  return withTenant(tenantOf(created), (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        payload: ledgerEntries.payload,
        subject: ledgerEntries.subject,
      })
      .from(ledgerEntries)
      .where(
        and(
          eq(ledgerEntries.workspaceId, created.workspaceId),
          sql`${ledgerEntries.type} in ('provider.connected', 'provider.disconnected', 'org.updated')`,
        ),
      )
      .orderBy(ledgerEntries.seq),
  );
}

describe('model provider service', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  const fake = scriptedProviders();
  const { agents, paused } = recordingAgents();
  const deps = { vault, keyTesters: fake.adapters, agents };
  /** Everything any service returned, to prove no key ever leaves them. */
  const returned: unknown[] = [];
  const keep = <T>(value: T): T => {
    returned.push(value);
    return value;
  };

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp();
    bravo = await signUp();
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('lists every provider as not connected for a new organisation', async () => {
    const view = keep(await listModelProviders(tenantOf(acme)));
    expect(view.fallback).toBeNull();
    expect(view.providers.map((p) => [p.provider, p.status])).toEqual([
      ['anthropic', 'disconnected'],
      ['openai', 'disconnected'],
      ['google', 'disconnected'],
      ['mistral', 'disconnected'],
      ['azure', 'disconnected'],
    ]);
  });

  it('stores nothing when the test call refuses the key', async () => {
    const before = fake.calls.length;
    const error = await connectProvider(
      managerOf(acme),
      { provider: 'anthropic', apiKey: 'sk-ant-invalid-key-000000' },
      deps,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).detail).toBe(
      'The provider refused this key. Check it and try again.',
    );
    expect(fake.calls.length).toBe(before + 1);
    const rows = await withTenant(tenantOf(acme), (tx) => tx.select().from(providerCredentials));
    expect(rows).toEqual([]);
    const unavailable = await connectProvider(
      managerOf(acme),
      { provider: 'anthropic', apiKey: 'sk-ant-unavailable-0000' },
      deps,
    ).catch((e: unknown) => e);
    expect((unavailable as ProviderError).detail).toBe(
      'Anthropic did not answer the test call (unavailable). Try again in a moment.',
    );
  });

  it('tests, seals and stores a key, returning only the hint, and writes the ledger', async () => {
    const connected = keep(
      await connectProvider(
        managerOf(acme),
        { provider: 'anthropic', apiKey: `  ${KEY}  `, routing: 'uk' },
        deps,
      ),
    );
    expect(connected).toEqual({
      provider: 'anthropic',
      label: 'Anthropic',
      models: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5'],
      status: 'connected',
      keyHint: 'sk-ant…4f2c',
      routing: 'uk',
      endpoint: null,
      connectedAt: expect.any(String),
      usedBy: [{ id: 'ag_concierge', name: 'Guest concierge' }],
    });
    expect(fake.calls.at(-1)).toEqual({
      kind: 'testKey',
      provider: 'anthropic',
      endpoint: undefined,
      keyLength: KEY.length,
    });

    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(providerCredentials).where(eq(providerCredentials.provider, 'anthropic')),
    );
    expect(row?.encryptedKey).toMatch(/^cv2\./);
    expect(row?.encryptedKey).not.toContain('PLAINTEXT');
    expect(row?.connectedBy).toBe(acme.userId);
    // Sealed for this organisation and provider, under the organisation's data key.
    expect(
      await vault.decrypt(
        { orgId: acme.orgId, purpose: providerSecretPurpose('anthropic') },
        String(row?.encryptedKey),
      ),
    ).toBe(KEY);
    await expect(
      vault.decrypt(
        { orgId: acme.orgId, purpose: providerSecretPurpose('openai') },
        String(row?.encryptedKey),
      ),
    ).rejects.toThrow();
    expect(await orgDataKeyStore().list(acme.orgId)).toHaveLength(1);

    const [entry] = await ledgerOf(acme);
    expect(entry).toEqual({
      type: 'provider.connected',
      summary: 'Anthropic connected',
      subject: { kind: 'provider', id: 'anthropic' },
      payload: { provider: 'anthropic', routing: 'uk', rotated: false },
    });
  });

  it('refuses a second connect and rotates the key after a new test call', async () => {
    await expect(
      connectProvider(managerOf(acme), { provider: 'anthropic', apiKey: ROTATED }, deps),
    ).rejects.toBeInstanceOf(Conflict);
    await expect(
      rotateProviderKey(managerOf(acme), { provider: 'openai', apiKey: OPENAI_KEY }, deps),
    ).rejects.toBeInstanceOf(Conflict);
    const rotated = keep(
      await rotateProviderKey(managerOf(acme), { provider: 'anthropic', apiKey: ROTATED }, deps),
    );
    expect([rotated.keyHint, rotated.routing]).toEqual(['sk-ant…9a1b', 'eu']);
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(providerCredentials).where(eq(providerCredentials.provider, 'anthropic')),
    );
    expect(
      await vault.decrypt(
        { orgId: acme.orgId, purpose: providerSecretPurpose('anthropic') },
        String(row?.encryptedKey),
      ),
    ).toBe(ROTATED);
    expect((await ledgerOf(acme)).at(-1)).toMatchObject({
      summary: 'Anthropic key rotated',
      payload: { provider: 'anthropic', routing: 'eu', rotated: true },
    });
  });

  it('needs an Azure endpoint on Azure hosts and keeps it on rotate', async () => {
    const missing = await connectProvider(
      managerOf(acme),
      { provider: 'azure', apiKey: 'azure-key-0123456789abcdef' },
      deps,
    ).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(ValidationFailed);
    const elsewhere = await connectProvider(
      managerOf(acme),
      { provider: 'azure', apiKey: 'azure-key-0123456789abcdef', endpoint: 'https://evil.example' },
      deps,
    ).catch((e: unknown) => e);
    expect(elsewhere).toBeInstanceOf(ValidationFailed);
    const azure = keep(
      await connectProvider(
        managerOf(acme),
        {
          provider: 'azure',
          apiKey: 'azure-key-0123456789abcdef',
          endpoint: 'https://contoso.openai.azure.com',
        },
        deps,
      ),
    );
    expect(azure.endpoint).toBe('https://contoso.openai.azure.com');
    keep(
      await rotateProviderKey(
        managerOf(acme),
        { provider: 'azure', apiKey: 'azure-key-rotated-0123456789' },
        deps,
      ),
    );
    expect(fake.calls.at(-1)).toMatchObject({
      provider: 'azure',
      endpoint: 'https://contoso.openai.azure.com',
    });
    expect((await ledgerOf(acme)).at(-1)?.payload).toMatchObject({
      endpointHost: 'contoso.openai.azure.com',
    });
  });

  it('sets the fallback to a connected provider only and records before and after', async () => {
    const notConnected = await setProviderFallback(managerOf(acme), {
      provider: 'openai',
      model: 'gpt-5',
    }).catch((e: unknown) => e);
    expect(notConnected).toBeInstanceOf(ValidationFailed);
    keep(await connectProvider(managerOf(acme), { provider: 'openai', apiKey: OPENAI_KEY }, deps));
    expect(
      keep(await setProviderFallback(managerOf(acme), { provider: 'openai', model: 'gpt-5' })),
    ).toEqual({ provider: 'openai', model: 'gpt-5' });
    // Saving the same value again writes nothing.
    const entries = (await ledgerOf(acme)).length;
    await setProviderFallback(managerOf(acme), { provider: 'openai', model: 'gpt-5' });
    expect((await ledgerOf(acme)).length).toBe(entries);
    expect((await ledgerOf(acme)).at(-1)).toEqual({
      type: 'org.updated',
      summary: 'Fallback model changed',
      subject: { kind: 'organisation', id: acme.orgId },
      payload: {
        before: { fallbackProvider: null, fallbackModel: null },
        after: { fallbackProvider: 'openai', fallbackModel: 'gpt-5' },
      },
    });
    expect(keep(await listModelProviders(tenantOf(acme))).fallback).toEqual({
      provider: 'openai',
      model: 'gpt-5',
    });
  });

  it('refuses a fallback model with no price on the price list, so budgets always count it (D-129)', async () => {
    const entries = (await ledgerOf(acme)).length;
    const pricedModels = async () => new Map<ProviderId, string[]>([['openai', ['gpt-5']]]);
    const refused = await setProviderFallback(
      managerOf(acme),
      { provider: 'openai', model: 'gpt-5-mini' },
      { pricedModels },
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationFailed);
    expect((refused as ValidationFailed).message).toBe('The fallback could not be saved.');
    expect((refused as ValidationFailed).issues).toEqual([
      { path: 'model', message: PROVIDER_COPY.fallbackUnpriced },
    ]);
    expect((await ledgerOf(acme)).length).toBe(entries);
    expect(keep(await listModelProviders(tenantOf(acme))).fallback).toEqual({
      provider: 'openai',
      model: 'gpt-5',
    });
    // A priced model is still accepted with the same price list.
    expect(
      keep(
        await setProviderFallback(
          managerOf(acme),
          { provider: 'openai', model: 'gpt-5' },
          { pricedModels },
        ),
      ),
    ).toEqual({ provider: 'openai', model: 'gpt-5' });
  });

  it('disconnects: clears the key, pauses the agents using it and clears a fallback on it', async () => {
    const result = keep(await disconnectProvider(managerOf(acme), 'openai', { agents }));
    expect(result).toEqual({ provider: 'openai', agentsPaused: [], fallbackCleared: true });
    const anthropic = keep(await disconnectProvider(managerOf(acme), 'anthropic', { agents }));
    expect(anthropic.agentsPaused).toEqual([{ id: 'ag_concierge', name: 'Guest concierge' }]);
    expect(paused).toEqual(['openai', 'anthropic']);
    await expect(
      disconnectProvider(managerOf(acme), 'anthropic', { agents }),
    ).rejects.toBeInstanceOf(Conflict);
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(providerCredentials).where(eq(providerCredentials.provider, 'anthropic')),
    );
    expect(row).toMatchObject({
      status: 'disconnected',
      encryptedKey: null,
      keyHint: null,
      routing: null,
    });
    const view = keep(await listModelProviders(tenantOf(acme), { agents }));
    expect(view.fallback).toBeNull();
    expect(view.providers.find((p) => p.provider === 'anthropic')).toMatchObject({
      status: 'disconnected',
      keyHint: null,
    });
    expect((await ledgerOf(acme)).filter((e) => e.type === 'provider.disconnected')).toEqual([
      {
        type: 'provider.disconnected',
        summary: 'OpenAI disconnected',
        subject: { kind: 'provider', id: 'openai' },
        payload: { provider: 'openai', agentsPaused: [], fallbackCleared: true },
      },
      {
        type: 'provider.disconnected',
        summary: 'Anthropic disconnected',
        subject: { kind: 'provider', id: 'anthropic' },
        payload: { provider: 'anthropic', agentsPaused: ['ag_concierge'], fallbackCleared: false },
      },
    ]);
    // Reconnecting after a disconnect works.
    keep(await connectProvider(managerOf(acme), { provider: 'anthropic', apiKey: KEY }, deps));
  });

  it('lets only owners and admins manage providers, and every member list them', async () => {
    for (const role of ['builder', 'approver', 'viewer']) {
      const manager = managerOf(acme, role);
      await expect(
        connectProvider(manager, { provider: 'mistral', apiKey: 'mistral-key-0123456789' }, deps),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(disconnectProvider(manager, 'anthropic')).rejects.toBeInstanceOf(Forbidden);
      await expect(
        setProviderFallback(manager, { provider: null, model: null }),
      ).rejects.toBeInstanceOf(Forbidden);
    }
    keep(
      await connectProvider(
        managerOf(acme, 'admin'),
        { provider: 'mistral', apiKey: 'mistral-key-0123456789' },
        deps,
      ),
    );
  });

  it('isolates organisations', async () => {
    const view = keep(await listModelProviders(tenantOf(bravo)));
    expect(view.providers.every((p) => p.status === 'disconnected')).toBe(true);
    const rows = await withTenant(tenantOf(bravo), (tx) => tx.select().from(providerCredentials));
    expect(rows).toEqual([]);
    await expect(disconnectProvider(managerOf(bravo), 'anthropic')).rejects.toBeInstanceOf(
      Conflict,
    );
    // bravo's own key is sealed under bravo's data key and cannot be opened as acme's.
    keep(await connectProvider(managerOf(bravo), { provider: 'anthropic', apiKey: KEY }, deps));
    const [row] = await withTenant(tenantOf(bravo), (tx) => tx.select().from(providerCredentials));
    await expect(
      vault.decrypt(
        { orgId: acme.orgId, purpose: providerSecretPurpose('anthropic') },
        String(row?.encryptedKey),
      ),
    ).rejects.toThrow();
  });

  it('never lets a key or its sealed text be selected through any service or the ledger', async () => {
    const sealed = await withTenant(tenantOf(acme), (tx) =>
      tx.select({ value: providerCredentials.encryptedKey }).from(providerCredentials),
    );
    const secrets = [
      KEY,
      ROTATED,
      OPENAI_KEY,
      'azure-key-0123456789abcdef',
      'mistral-key-0123456789',
    ]
      .concat(sealed.map((s) => s.value ?? '').filter(Boolean))
      .flatMap((secret) => [secret, secret.slice(6, -4)]);
    const everything = JSON.stringify(returned) + JSON.stringify(await ledgerOf(acme));
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(returned.length).toBeGreaterThan(10);
    // The chain still verifies after every write.
    expect((await verify(tenantOf(acme), acme.workspaceId, { record: false })).ok).toBe(true);
  });
  it('re-wraps every organisation after a KEK change, so the old KEK can go (vault:rewrap)', async () => {
    const next = localKekProvider(Uint8Array.from(randomBytes(32)));
    const ring = createVault(kekKeyring(next, [oldKek]), { keys: orgDataKeyStore() });
    const result = await rewrapDataKeys({ vault: ring, kek: next, rotateDataKeys: true });
    expect(result.organisations).toBeGreaterThanOrEqual(2);
    expect(result.rewrapped).toBe(result.organisations);
    expect(result.rotated).toBeGreaterThanOrEqual(2);
    expect(await rewrapDataKeys({ vault: ring, kek: next })).toEqual({
      organisations: 0,
      rewrapped: 0,
      rotated: 0,
    });
    // The new KEK alone opens keys sealed before the change, through listModelProviders' callers.
    const resolver = createVault(next, { keys: orgDataKeyStore() });
    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx.select().from(providerCredentials).where(eq(providerCredentials.provider, 'anthropic')),
    );
    expect(
      await resolver.decrypt(
        { orgId: acme.orgId, purpose: providerSecretPurpose('anthropic') },
        String(row?.encryptedKey),
      ),
    ).toBe(KEY);
  });
});
