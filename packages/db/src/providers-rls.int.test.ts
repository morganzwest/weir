// provider_credentials, org_settings and org_data_keys (SPEC §10, SEC-01, SEC-03, D-21, D-116):
// tenant isolation, grants, check constraints and the data key store. Runs against the real
// infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import {
  orgDataKeyStore,
  orgsWithDataKeysNotWrappedBy,
  type WrappedDataKey,
} from './org-data-keys';
import { organisations, orgDataKeys, orgSettings, providerCredentials, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Providers test' };
const SEALED = 'cv2.eyJ2IjoxLCJuIjoiYSIsImMiOiJiIn0';

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('Expected the statement to fail.');
}

const INSUFFICIENT_PRIVILEGE = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

interface Tenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceId = newId('ws');
  return { orgId, workspaceId, ctx: { orgId, workspaceIds: [workspaceId], actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    await tx
      .insert(workspaces)
      .values({ id: tenant.workspaceId, orgId: tenant.orgId, name: 'Production' });
  });
}

const connected = (tenant: Tenant, provider = 'anthropic') => ({
  id: newId('pcr'),
  orgId: tenant.orgId,
  provider,
  status: 'connected',
  encryptedKey: SEALED,
  keyHint: 'sk-ant…4f2c',
  routing: 'eu',
});

const wrapped = (keyRef: string, byte: number): WrappedDataKey => ({
  provider: 'local-file',
  keyRef,
  ciphertext: new Uint8Array(60).fill(byte),
});

describe('provider credential tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(providerCredentials).values(connected(a));
      await tx
        .insert(orgSettings)
        .values({ orgId: a.orgId, fallbackProvider: 'openai', fallbackModel: 'gpt-5' });
    });
    await withTenant(b.ctx, (tx) => tx.insert(providerCredentials).values(connected(b, 'openai')));
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows an organisation only its own provider keys, settings and data keys', async () => {
    const store = orgDataKeyStore();
    await store.createFirst(a.orgId, wrapped('sha256:a', 1));
    await store.createFirst(b.orgId, wrapped('sha256:a', 2));
    const read = (ctx: TenantCtx) =>
      withTenant(ctx, async (tx) => ({
        providers: (await tx.select().from(providerCredentials)).map((r) => [r.orgId, r.provider]),
        settings: (await tx.select().from(orgSettings)).map((r) => r.orgId),
        keys: (await tx.select().from(orgDataKeys)).map((r) => r.orgId),
      }));
    expect(await read(a.ctx)).toEqual({
      providers: [[a.orgId, 'anthropic']],
      settings: [a.orgId],
      keys: [a.orgId],
    });
    expect(await read(b.ctx)).toEqual({
      providers: [[b.orgId, 'openai']],
      settings: [],
      keys: [b.orgId],
    });
  });

  it('ignores app.dek_sweep on the app role, so it cannot read other organisations data keys', async () => {
    const store = orgDataKeyStore();
    await store.createFirst(a.orgId, wrapped('sha256:a', 1));
    await store.createFirst(b.orgId, wrapped('sha256:a', 2));
    const swept = await withTenant(a.ctx, async (tx) => {
      await tx.execute(sql`select set_config('app.dek_sweep', 'on', true)`);
      const rows = await tx.execute<{ org_id: string }>(sql`select org_id from org_data_keys`);
      return rows.rows.map((r) => r.org_id);
    });
    expect(swept).toEqual([a.orgId]);
    // Without a tenant at all, the sweep setting alone shows nothing.
    const db = await appDatabase();
    const client = await db.$client.connect();
    try {
      await client.query('begin');
      await client.query("select set_config('app.dek_sweep', 'on', true)");
      const rows = await client.query<{ org_id: string }>('select org_id from org_data_keys');
      await client.query('rollback');
      expect(rows.rows).toEqual([]);
    } finally {
      client.release();
    }
    // The owner-run sweep function still sees every organisation.
    const orgs = await orgsWithDataKeysNotWrappedBy({ provider: 'local-file', keyRef: 'sha256:z' });
    expect(orgs).toEqual(expect.arrayContaining([a.orgId, b.orgId]));
  });

  it('refuses writes into another organisation', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(providerCredentials).values(connected(b, 'google'))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(orgSettings).values({ orgId: b.orgId }))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(providerCredentials)
        .set({ routing: 'uk' })
        .where(eq(providerCredentials.orgId, b.orgId))
        .returning({ id: providerCredentials.id }),
    );
    expect(updated).toEqual([]);
  });

  it('stores sealed keys only, and connected rows carry a key, hint and routing', async () => {
    const plaintext = { ...connected(a, 'mistral'), encryptedKey: 'sk-plaintext-key-0123456789' };
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(providerCredentials).values(plaintext))),
    ).toBe(CHECK_VIOLATION);
    const keyless = { ...connected(a, 'mistral'), encryptedKey: null };
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(providerCredentials).values(keyless))),
    ).toBe(CHECK_VIOLATION);
    const azureWithoutEndpoint = connected(a, 'azure');
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(providerCredentials).values(azureWithoutEndpoint)),
      ),
    ).toBe(CHECK_VIOLATION);
    const azureElsewhere = { ...connected(a, 'azure'), endpoint: 'https://evil.example' };
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.insert(providerCredentials).values(azureElsewhere)),
      ),
    ).toBe(CHECK_VIOLATION);
    const duplicate = connected(a, 'anthropic');
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(providerCredentials).values(duplicate))),
    ).toBe(UNIQUE_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(orgSettings).values({ orgId: a.orgId, fallbackProvider: 'openai' }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.insert(orgSettings).values({ orgId: a.orgId }))),
    ).toBe(UNIQUE_VIOLATION);
  });

  it('never lets the app delete rows or move them to another provider or organisation', async () => {
    for (const statement of [
      sql`delete from provider_credentials`,
      sql`delete from org_settings`,
      sql`delete from org_data_keys`,
      sql`update provider_credentials set provider = 'google'`,
      sql`update provider_credentials set org_id = org_id`,
      sql`update org_data_keys set version = version`,
      sql`update org_settings set currency = 'GBP'`,
    ]) {
      expect(await failure(withTenant(a.ctx, (tx) => tx.execute(statement)))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
    }
  });

  it('keeps one active data key, rotates atomically and never reactivates a retired key', async () => {
    const tenant = makeTenant();
    await seed(tenant, 'charlie');
    const store = orgDataKeyStore();
    const [first, second] = await Promise.all([
      store.createFirst(tenant.orgId, wrapped('sha256:old', 3)),
      store.createFirst(tenant.orgId, wrapped('sha256:old', 4)),
    ]);
    expect(first?.version).toBe(1);
    expect(second?.wrapped.ciphertext).toEqual(first?.wrapped.ciphertext);
    const rotated = await store.rotate(tenant.orgId, wrapped('sha256:old', 5));
    expect(rotated.version).toBe(2);
    expect((await store.list(tenant.orgId)).map((k) => [k.version, k.active])).toEqual([
      [1, false],
      [2, true],
    ]);
    expect((await store.active(tenant.orgId))?.version).toBe(2);
    expect((await store.get(tenant.orgId, 1))?.wrapped.keyRef).toBe('sha256:old');
    expect(
      await failure(
        withTenant(tenant.ctx, (tx) =>
          tx.execute(
            sql`update org_data_keys set status = 'active', retired_at = null where version = 1`,
          ),
        ),
      ),
    ).toBe(CHECK_VIOLATION);

    // Re-wrap only from the expected previous KEK; the sweep lists organisations still on it.
    expect(
      (
        await orgsWithDataKeysNotWrappedBy({ provider: 'local-file', keyRef: 'sha256:new' })
      ).includes(tenant.orgId),
    ).toBe(true);
    expect(
      await store.rewrap(tenant.orgId, 1, wrapped('sha256:new', 6), {
        provider: 'local-file',
        keyRef: 'sha256:other',
      }),
    ).toBe(false);
    for (const version of [1, 2]) {
      expect(
        await store.rewrap(tenant.orgId, version, wrapped('sha256:new', 6), {
          provider: 'local-file',
          keyRef: 'sha256:old',
        }),
      ).toBe(true);
    }
    expect(
      (
        await orgsWithDataKeysNotWrappedBy({ provider: 'local-file', keyRef: 'sha256:new' })
      ).includes(tenant.orgId),
    ).toBe(false);
  });

  it('refuses organisation IDs that are not TypeIDs without querying', async () => {
    await expect(orgDataKeyStore().active('org_a; drop table x')).rejects.toThrow(
      'A data key needs an organisation ID.',
    );
  });
});
