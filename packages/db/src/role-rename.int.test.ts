// The Conduit to Weir rename on an existing database (D-204): a database migrated under the old
// role names gets its roles renamed in place by infra/postgres/init/00-roles.sql (superuser), then
// migration 0036 as weir_owner. Ownership, grants and RLS policies follow the role OIDs.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from './client';
import { currentRoleNames, migrationsFolder, runMigrations } from './migrate';

describe('currentRoleNames', () => {
  it('maps the historical role names and nothing else', () => {
    expect(
      currentRoleNames(
        'GRANT SELECT ON t TO conduit_app; ALTER TABLE t OWNER TO conduit_owner; GRANT pg_monitor TO conduit_monitor;',
      ),
    ).toBe(
      'GRANT SELECT ON t TO weir_app; ALTER TABLE t OWNER TO weir_owner; GRANT pg_monitor TO weir_monitor;',
    );
    const untouched =
      "CREATE FUNCTION conduit_approvals_guard() ...; current_setting('conduit.privacy_scrub', true)";
    expect(currentRoleNames(untouched)).toBe(untouched);
  });
});

describe('renaming the roles of a database migrated before the rebrand', () => {
  let pg: TestPostgres;
  let legacy = '';

  beforeAll(async () => {
    pg = await startPostgres(); // roles only
    // Recreate the pre-rebrand state: old role names, migrations 0000-0035 applied verbatim.
    await pg.psql(
      'ALTER ROLE weir_owner RENAME TO conduit_owner; ALTER ROLE weir_app RENAME TO conduit_app;',
    );
    legacy = mkdtempSync(join(tmpdir(), 'weir-legacy-migrations-'));
    cpSync(migrationsFolder, legacy, { recursive: true });
    const journalPath = join(legacy, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as { entries: { tag: string }[] };
    journal.entries = journal.entries.filter((e) => Number(e.tag.slice(0, 4)) < 36);
    writeFileSync(journalPath, JSON.stringify(journal));
    const legacyOwnerUrl = pg.ownerUrl.replace('//weir_owner:', '//conduit_owner:');
    const owner = openDatabase('owner', legacyOwnerUrl, 1);
    try {
      await migrate(owner.db, { migrationsFolder: legacy });
    } finally {
      await owner.close();
    }
  }, 180_000);

  afterAll(async () => {
    await pg?.stop();
    rmSync(legacy, { recursive: true, force: true });
  });

  it('renames the roles in place and 0036 finishes the rename with grants and RLS intact', async () => {
    const before = await pg.psql(
      "select count(*) from information_schema.role_table_grants where grantee = 'conduit_app'",
    );
    expect(Number(before)).toBeGreaterThan(0);
    // Later migrations (0038 onwards) add grants of their own; compare only these tables.
    const legacyTables = await pg.psql(
      "select string_agg(distinct table_name, ',') from information_schema.role_table_grants where grantee = 'conduit_app'",
    );

    await pg.psql('\\i /docker-entrypoint-initdb.d/00-roles.sql');
    await runMigrations(pg.ownerUrl);

    expect(await pg.psql("select count(*) from pg_roles where rolname like 'conduit%'")).toBe('0');
    expect(
      await pg.psql(
        `select count(*) from information_schema.role_table_grants where grantee = 'weir_app' and table_name = any(string_to_array('${legacyTables}', ','))`,
      ),
    ).toBe(before);
    expect(
      await pg.psql(
        "select count(*) from pg_tables where schemaname = 'public' and tableowner <> 'weir_owner'",
      ),
    ).toBe('0');
    // Forced RLS and the policies are untouched by a rename.
    expect(
      await pg.psql(
        "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity and not c.relforcerowsecurity",
      ),
    ).toBe('0');
    expect(Number(await pg.psql('select count(*) from pg_policies'))).toBeGreaterThan(0);
    expect(await pg.psql("select count(*) from pg_proc where proname like 'conduit\\_%'")).toBe(
      '0',
    );
    expect(
      await pg.psql(
        "select prosrc like '%weir_owner%' from pg_proc where proname = 'weir_approvals_guard'",
      ),
    ).toBe('t');
  });
});
