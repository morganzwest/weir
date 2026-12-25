// One organisation per install (ADR 0004): install_has_organisation() and install_claim() answer
// a yes or no question about every organisation without letting weir_app read any of them. Runs
// against the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId } from './ids';
import { claimInstall, installHasOrganisation } from './install';
import { runMigrations } from './migrate';
import { organisations } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Install test' };
const ctx = (orgId: OrgId): TenantCtx => ({ orgId, workspaceIds: [], actor });

describe('install functions', () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('lets one of two transactions claim an empty install; the other waits, then is refused', async () => {
    expect(await installHasOrganisation()).toBe(false);

    const first = newId('org');
    const second = newId('org');
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let claimed = () => {};
    const firstClaimed = new Promise<void>((resolve) => {
      claimed = resolve;
    });

    const winner = withTenant(ctx(first), async (tx) => {
      const ok = await claimInstall(tx);
      claimed();
      await held;
      await tx.insert(organisations).values({ id: first, name: 'First', slug: 'first' });
      return ok;
    });
    await firstClaimed;

    let settled = false;
    const loser = withTenant(ctx(second), (tx) => claimInstall(tx)).finally(() => {
      settled = true;
    });
    // The second claim is blocked on the lock, not answered from a stale read.
    await expect
      .poll(() =>
        pg.psql("select count(*) from pg_locks where locktype = 'advisory' and not granted"),
      )
      .toBe('1');
    expect(settled).toBe(false);

    release();
    expect(await winner).toBe(true);
    expect(await loser).toBe(false);
    expect(await installHasOrganisation()).toBe(true);
  });

  it('frees the claim when the transaction that took it rolls back', async () => {
    await pg.psql('delete from organisations');
    await expect(
      withTenant(ctx(newId('org')), async (tx) => {
        expect(await claimInstall(tx)).toBe(true);
        throw new Error('sign-up failed');
      }),
    ).rejects.toThrow('sign-up failed');
    expect(await withTenant(ctx(newId('org')), (tx) => claimInstall(tx))).toBe(true);
  });

  it('never opens other organisations to the caller, during or after the check', async () => {
    const other = newId('org');
    await withTenant(ctx(other), (tx) =>
      tx.insert(organisations).values({ id: other, name: 'Other', slug: 'other' }),
    );
    const seen = await withTenant(ctx(newId('org')), async (tx) => {
      expect(await claimInstall(tx)).toBe(false);
      const after = await tx.select().from(organisations);
      // weir_app can set any custom setting; the policy is for weir_owner only.
      await tx.execute(sql`select set_config('app.install_check', 'on', true)`);
      return [...after, ...(await tx.select().from(organisations))];
    });
    expect(seen).toEqual([]);
  });

  it('is callable by weir_app and weir_owner only', async () => {
    const out = await pg.psql(
      `select p.proname || ':' || coalesce(string_agg(distinct a.grantee::regrole::text, ',' order by a.grantee::regrole::text), '')
         from pg_proc p, aclexplode(p.proacl) a
        where p.proname in ('install_has_organisation', 'install_claim')
        group by p.proname order by p.proname`,
    );
    expect(out.split('\n')).toEqual([
      'install_claim:weir_app,weir_owner',
      'install_has_organisation:weir_app,weir_owner',
    ]);
  });
});
