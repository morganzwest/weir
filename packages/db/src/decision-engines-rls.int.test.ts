// decision_engines (D-307, D-309, SEC-01): tenant isolation, grants (insert, select and delete;
// D-309: update of the key and model columns only), the engine, key and model checks, and the
// migration's backfill (Jev set up for every organisation with a Jev that is not deleted). Runs against the real infra/postgres image, roles
// and migrations.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId, type WorkspaceId } from './ids';
import { runMigrations } from './migrate';
import { agents, decisionEngines, organisations, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Decision engines test' };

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

async function addJev(tenant: Tenant, deleted = false): Promise<void> {
  await withTenant(tenant.ctx, (tx) =>
    tx.insert(agents).values({
      id: newId('ag'),
      orgId: tenant.orgId,
      workspaceId: tenant.workspaceId,
      kind: 'jev',
      name: `Front desk rules ${Math.random().toString(36).slice(2, 8)}`,
      purpose: 'Answers parking questions.',
      provider: null,
      model: null,
      systemPrompt: null,
      temperature: null,
      maxTokens: null,
      dailyBudgetPence: null,
      jevRules: { rules: [], otherwise: null },
      ...(deleted ? { deletedAt: new Date().toISOString() } : {}),
    }),
  );
}

const enginesOf = (tenant: Tenant) =>
  withTenant(tenant.ctx, async (tx) =>
    (await tx.select().from(decisionEngines)).map((row) => [row.orgId, row.engine]),
  );

describe('decision_engines (D-307)', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows an organisation only its own engines and refuses writes into another', async () => {
    await withTenant(a.ctx, (tx) =>
      tx.insert(decisionEngines).values({ orgId: a.orgId, engine: 'jev' }),
    );
    expect(await enginesOf(a)).toEqual([[a.orgId, 'jev']]);
    expect(await enginesOf(b)).toEqual([]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(decisionEngines).values({ orgId: b.orgId, engine: 'jev' }),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // B cannot turn A's engine off.
    const deleted = await withTenant(b.ctx, (tx) =>
      tx
        .delete(decisionEngines)
        .where(eq(decisionEngines.orgId, a.orgId))
        .returning({ orgId: decisionEngines.orgId }),
    );
    expect(deleted).toEqual([]);
    expect(await enginesOf(a)).toEqual([[a.orgId, 'jev']]);
  });

  it('allows one row per engine, known engines only, and no update of the engine or its set-up time', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.insert(decisionEngines).values({ orgId: a.orgId, engine: 'jev' }),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    for (const engine of ['anthropic', 'JEV', '']) {
      expect(
        await failure(
          withTenant(b.ctx, (tx) =>
            tx.insert(decisionEngines).values({ orgId: b.orgId, engine: engine as 'jev' }),
          ),
        ),
        engine,
      ).toBe(CHECK_VIOLATION);
    }
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(decisionEngines)
            .set({ enabledAt: new Date(0).toISOString() })
            .where(eq(decisionEngines.orgId, a.orgId)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // Turning off is a delete of the organisation's own row.
    const removed = await withTenant(a.ctx, (tx) =>
      tx
        .delete(decisionEngines)
        .where(eq(decisionEngines.orgId, a.orgId))
        .returning({ engine: decisionEngines.engine }),
    );
    expect(removed).toEqual([{ engine: 'jev' }]);
  });

  it('D-309: updates only the key and model of its own row, under the checks', async () => {
    await withTenant(a.ctx, (tx) =>
      tx.insert(decisionEngines).values({ orgId: a.orgId, engine: 'jev' }),
    );
    const [row] = await withTenant(a.ctx, (tx) =>
      tx.select().from(decisionEngines).where(eq(decisionEngines.orgId, a.orgId)),
    );
    // The 0059 backfill shape: no key, the default model.
    expect(row).toMatchObject({ encryptedKey: null, keyHint: null, model: 'jev-latest' });
    const keyed = await withTenant(a.ctx, (tx) =>
      tx
        .update(decisionEngines)
        .set({
          encryptedKey: 'sealed',
          keyHint: '…a1b2',
          keySetAt: new Date(0).toISOString(),
          model: 'jev-1.14.0',
        })
        .where(eq(decisionEngines.orgId, a.orgId))
        .returning({ model: decisionEngines.model }),
    );
    expect(keyed).toEqual([{ model: 'jev-1.14.0' }]);
    // Another organisation's row is invisible to an update.
    const other = await withTenant(b.ctx, (tx) =>
      tx
        .update(decisionEngines)
        .set({ model: 'jev-preview' })
        .where(eq(decisionEngines.orgId, a.orgId))
        .returning({ model: decisionEngines.model }),
    );
    expect(other).toEqual([]);
    // A key without its hint, or an unknown model, is refused.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(decisionEngines)
            .set({ keyHint: null })
            .where(eq(decisionEngines.orgId, a.orgId)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(decisionEngines)
            .set({ model: 'gpt-5' })
            .where(eq(decisionEngines.orgId, a.orgId)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    await withTenant(a.ctx, (tx) =>
      tx.delete(decisionEngines).where(eq(decisionEngines.orgId, a.orgId)),
    );
  });

  it('sees nothing without a tenant', async () => {
    await withTenant(a.ctx, (tx) =>
      tx.insert(decisionEngines).values({ orgId: a.orgId, engine: 'jev' }),
    );
    expect(await pg.psql('select count(*) from decision_engines', 'weir_app')).toBe('0');
    await withTenant(a.ctx, (tx) =>
      tx.delete(decisionEngines).where(eq(decisionEngines.orgId, a.orgId)),
    );
  });

  it('backfills Jev for organisations that have a Jev that is not deleted', async () => {
    const c = makeTenant();
    await seed(c, 'charlie');
    await addJev(a);
    await addJev(a);
    await addJev(c, true);
    const folder = fileURLToPath(new URL('../migrations/', import.meta.url));
    const file = readdirSync(folder).find((name) => name.endsWith('_decision_engines.sql'));
    if (!file) throw new Error('the decision engines migration is missing');
    const migration = readFileSync(`${folder}${file}`, 'utf8');
    const backfill = migration.slice(
      migration.indexOf('-- backfill:start'),
      migration.indexOf('-- backfill:end'),
    );
    expect(backfill).toContain('INSERT INTO decision_engines');
    // As the migration runs it, with agents' RLS lifted (superuser here).
    await pg.psql(backfill);
    expect(await enginesOf(a)).toEqual([[a.orgId, 'jev']]);
    // B has no Jev; C's only Jev is deleted.
    expect(await enginesOf(b)).toEqual([]);
    expect(await enginesOf(c)).toEqual([]);
    // Running it again changes nothing.
    await pg.psql(backfill);
    expect(await enginesOf(a)).toEqual([[a.orgId, 'jev']]);
  });
});
