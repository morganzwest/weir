// priced_models (SPEC §10, D-118): the seeded price list, the global read, and that the
// application role can read but never write prices (only platform migrations change them).
// Runs against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appDatabase, closeDatabase, configureDatabase, ownerDatabase } from './client';
import { newId } from './ids';
import { runMigrations } from './migrate';
import { listPricedModels } from './priced-models';
import { organisations, pricedModels } from './schema';
import { withTenant } from './tenant';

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

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres();
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  await runMigrations(pg.ownerUrl);
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const row = (overrides: Partial<typeof pricedModels.$inferInsert> = {}) => ({
  id: newId('prm'),
  provider: 'openai',
  model: 'gpt-test',
  kind: 'chat',
  inPer1kGbp: '0.001',
  outPer1kGbp: '0.002',
  effectiveFrom: '2027-01-01T00:00:00Z',
  ...overrides,
});

describe('priced_models', () => {
  it('is seeded with the current list prices for every provider (D-118)', async () => {
    const rows = await listPricedModels();
    expect(rows).toHaveLength(15);
    expect(new Set(rows.map((r) => r.provider))).toEqual(
      new Set(['anthropic', 'openai', 'google', 'mistral', 'azure']),
    );
    const sonnet = rows.find((r) => r.model === 'claude-sonnet-5-5');
    expect(sonnet).toMatchObject({
      provider: 'anthropic',
      kind: 'chat',
      inPer1kGbp: '0.00240000',
      outPer1kGbp: '0.01200000',
      effectiveFrom: '2026-12-01T00:00:00.000Z',
    });
    const embedding = rows.find((r) => r.provider === 'openai' && r.kind === 'embedding');
    expect(embedding).toMatchObject({
      model: 'text-embedding-3-small',
      inPer1kGbp: '0.00001600',
      outPer1kGbp: '0.00000000',
    });
  });

  it('is readable inside any tenant transaction too (global reference data)', async () => {
    const orgId = newId('org');
    const ctx = { orgId, workspaceIds: [], actor: { kind: 'system', id: 'test', label: 'Test' } };
    await withTenant(ctx, (tx) =>
      tx.insert(organisations).values({ id: orgId, name: 'Prices', slug: `prices-${orgId}` }),
    );
    const rows = await withTenant(ctx, (tx) => tx.select().from(pricedModels));
    expect(rows).toHaveLength(15);
  });

  it('gives the application role read-only access', async () => {
    const app = await appDatabase();
    expect(await failure(app.insert(pricedModels).values(row()))).toBe(INSUFFICIENT_PRIVILEGE);
    expect(await failure(app.execute(sql`update priced_models set in_per_1k_gbp = 0`))).toBe(
      INSUFFICIENT_PRIVILEGE,
    );
    expect(await failure(app.execute(sql`delete from priced_models`))).toBe(INSUFFICIENT_PRIVILEGE);
    const grants = await ownerDatabase().$client.query<{ privilege_type: string }>(
      `select privilege_type from information_schema.role_table_grants
        where grantee = 'weir_app' and table_name = 'priced_models'`,
    );
    expect(grants.rows.map((g) => g.privilege_type)).toEqual(['SELECT']);
  });

  it('keeps price history: a later effective_from is a new row, the same one is refused', async () => {
    const owner = ownerDatabase();
    await owner.insert(pricedModels).values(row());
    await owner.insert(pricedModels).values(row({ effectiveFrom: '2027-02-01T00:00:00Z' }));
    expect(await failure(owner.insert(pricedModels).values(row()))).toBe(UNIQUE_VIOLATION);
    const history = (await listPricedModels()).filter((r) => r.model === 'gpt-test');
    expect(history.map((r) => r.effectiveFrom)).toEqual([
      '2027-01-01T00:00:00.000Z',
      '2027-02-01T00:00:00.000Z',
    ]);
  });

  it('checks provider, model name, kind and prices', async () => {
    const owner = ownerDatabase();
    for (const bad of [
      row({ provider: 'cohere' }),
      row({ model: ' spaced name' }),
      row({ kind: 'image' }),
      row({ inPer1kGbp: '-0.1' }),
      row({ kind: 'embedding', outPer1kGbp: '0.001' }),
      row({ id: 'prm_bad' as never }),
    ]) {
      expect(await failure(owner.insert(pricedModels).values(bad))).toBe(CHECK_VIOLATION);
    }
    // More than 8 decimal places cannot be stored exactly: Postgres rounds to the micro-penny.
    await owner.insert(pricedModels).values(row({ model: 'gpt-round', inPer1kGbp: '0.000000014' }));
    const [rounded] = (await listPricedModels()).filter((r) => r.model === 'gpt-round');
    expect(rounded?.inPer1kGbp).toBe('0.00000001');
  });
});
