// api_keys table (SPEC §10, FR-110, SEC-01, SEC-04, D-86): tenant isolation, column grants, check
// constraints and the pre-authentication lookup function. Runs against the real infra/postgres
// image, roles and migrations.

import { createHash } from 'node:crypto';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findApiKeyByPrefix } from './api-key-lookup';
import { closeDatabase, configureDatabase } from './client';
import { type ApiKeyId, newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { apiKeys, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'API keys table test' };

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
  workspaceIds: [WorkspaceId, WorkspaceId];
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  return { orgId, workspaceIds, ctx: { orgId, workspaceIds, actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, id] of tenant.workspaceIds.entries()) {
      await tx.insert(workspaces).values({ id, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
    }
  });
}

let counter = 0;
/** A distinct valid prefix per call (`cdt_` + 8 base32 characters). */
function nextPrefix(): string {
  counter += 1;
  return `cdt_${counter.toString(32).padStart(8, '0')}`;
}

function keyRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof apiKeys.$inferInsert> = {},
) {
  const prefix = patch.prefix ?? nextPrefix();
  return {
    id: newId('key') as ApiKeyId,
    orgId: tenant.orgId,
    workspaceId,
    name: 'Guest chat widget',
    prefix,
    secretHash: createHash('sha256').update(`${prefix}rest`).digest('hex'),
    scopes: ['events:write'],
    ...patch,
  };
}

/** Columns weir_app may read (everything but the secret hash). */
const visible = {
  id: apiKeys.id,
  workspaceId: apiKeys.workspaceId,
  prefix: apiKeys.prefix,
  status: apiKeys.status,
};

describe('api_keys table', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  const aKey = keyRow(a, a.workspaceIds[0]);
  const a2Key = keyRow(a, a.workspaceIds[1]);
  const bKey = keyRow(b, b.workspaceIds[0], { scopes: ['events:write', 'ledger:read'] });

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    await withTenant(a.ctx, (tx) => tx.insert(apiKeys).values([aKey, a2Key]));
    await withTenant(b.ctx, (tx) => tx.insert(apiKeys).values(bKey));
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the keys of its own workspaces', async () => {
    const seenB = await withTenant(b.ctx, (tx) => tx.select(visible).from(apiKeys));
    expect(seenB.map((r) => r.id)).toEqual([bKey.id]);
    const seenA1 = await withTenant(a1Only(), (tx) => tx.select(visible).from(apiKeys));
    expect(seenA1.map((r) => r.id)).toEqual([aKey.id]);
  });

  it('refuses writes into another tenant or workspace', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(apiKeys).values(keyRow(a, a.workspaceIds[0]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a1Only(), (tx) => tx.insert(apiKeys).values(keyRow(a, a.workspaceIds[1]))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const revoked = await withTenant(b.ctx, (tx) =>
      tx
        .update(apiKeys)
        .set({ status: 'revoked', revokedAt: '2026-12-05T10:00:00.000Z' })
        .where(sql`${apiKeys.id} = ${aKey.id}`)
        .returning({ id: apiKeys.id }),
    );
    expect(revoked).toEqual([]);
  });

  it('never lets the application read a secret hash or change what a key is', async () => {
    expect(
      await failure(withTenant(a.ctx, (tx) => tx.select({ h: apiKeys.secretHash }).from(apiKeys))),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    for (const patch of [
      { secretHash: 'f'.repeat(64) },
      { prefix: nextPrefix() },
      { scopes: ['ledger:read'] },
      { expiresAt: '2099-01-01T00:00:00.000Z' },
      { workspaceId: a.workspaceIds[1] },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(apiKeys).set(patch).where(sql`${apiKeys.id} = ${aKey.id}`),
          ),
        ),
        JSON.stringify(patch),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    expect(await failure(withTenant(a.ctx, (tx) => tx.delete(apiKeys)))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
  });

  it('lets the application revoke a key and record its last use', async () => {
    const row = keyRow(a, a.workspaceIds[0]);
    await withTenant(a.ctx, (tx) => tx.insert(apiKeys).values(row));
    const [updated] = await withTenant(a.ctx, (tx) =>
      tx
        .update(apiKeys)
        .set({
          status: 'revoked',
          revokedAt: '2026-12-05T10:00:00.000Z',
          lastUsedAt: '2026-12-05T09:59:00.000Z',
        })
        .where(sql`${apiKeys.id} = ${row.id}`)
        .returning({ status: apiKeys.status, revokedAt: apiKeys.revokedAt }),
    );
    expect(updated).toEqual({ status: 'revoked', revokedAt: '2026-12-05T10:00:00.000Z' });
  });

  it('enforces the key rules in the database', async () => {
    const ws = a.workspaceIds[0];
    const bad: Partial<typeof apiKeys.$inferInsert>[] = [
      { prefix: 'cdt_live_8f2' },
      { prefix: 'cdt_ABCDEFGH' },
      { secretHash: 'not-a-hash' },
      { scopes: [] },
      { scopes: ['events:write', 'admin:all'] },
      { contractNames: [] },
      { status: 'revoked' }, // revoked without revoked_at
      { revokedAt: '2026-12-05T10:00:00.000Z' }, // active with revoked_at
      { status: 'deleted' as 'active' },
      { name: '' },
    ];
    for (const patch of bad) {
      expect(
        await failure(withTenant(a.ctx, (tx) => tx.insert(apiKeys).values(keyRow(a, ws, patch)))),
        JSON.stringify(patch),
      ).toBe(CHECK_VIOLATION);
    }
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(apiKeys).values(keyRow(a, ws, { prefix: aKey.prefix })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
  });

  describe('findApiKeyByPrefix (D-86)', () => {
    it('finds a key of any tenant by its exact prefix, with its hash', async () => {
      const found = await findApiKeyByPrefix(bKey.prefix);
      expect(found).toEqual({
        id: bKey.id,
        orgId: b.orgId,
        workspaceId: b.workspaceIds[0],
        secretHash: bKey.secretHash,
        scopes: ['events:write', 'ledger:read'],
        status: 'active',
        expiresAt: null,
      });
      expect((await findApiKeyByPrefix(aKey.prefix))?.id).toBe(aKey.id);
    });

    it('returns ISO expiry timestamps', async () => {
      const row = keyRow(a, a.workspaceIds[0], { expiresAt: '2027-03-05T10:00:00.000Z' });
      await withTenant(a.ctx, (tx) => tx.insert(apiKeys).values(row));
      expect((await findApiKeyByPrefix(row.prefix))?.expiresAt).toBe('2027-03-05T10:00:00.000Z');
    });

    it('returns nothing for unknown, malformed or pattern-like prefixes', async () => {
      for (const prefix of ['cdt_zzzzzzzz', '', 'cdt_%', '%', 'cdt_live_8f2a', `${aKey.prefix}x`]) {
        expect(await findApiKeyByPrefix(prefix), prefix).toBeNull();
      }
    });

    it('does not let weir_app use the lookup setting to read other tenants', async () => {
      const seen = await withTenant(b.ctx, async (tx) => {
        await tx.execute(sql`select set_config('app.api_key_prefix', ${aKey.prefix}, true)`);
        return tx.select(visible).from(apiKeys);
      });
      expect(seen.map((r) => r.id)).toEqual([bKey.id]);
    });

    it('leaves no lookup setting behind in the calling transaction', async () => {
      const after = await withTenant(b.ctx, async (tx) => {
        await tx.execute(sql`select * from api_key_lookup(${aKey.prefix})`);
        const result = await tx.execute<{ v: string | null }>(
          sql`select current_setting('app.api_key_prefix', true) as v`,
        );
        return result.rows[0]?.v ?? null;
      });
      expect(after ?? '').toBe('');
    });

    it('is not executable by other roles and not readable by the owner without the setting', async () => {
      const ownerRows = await pg.psql('select count(*) from api_keys', 'weir_owner');
      expect(ownerRows.trim()).toBe('0');
      const grants = await pg.psql(
        "select has_function_privilege('public', 'api_key_lookup(text)', 'execute')",
      );
      expect(grants.trim()).toBe('f');
    });
  });
});
