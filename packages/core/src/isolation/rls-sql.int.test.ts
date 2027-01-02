// Tenant isolation, direct SQL (T8.2, SPEC §12.2, SEC-01, SEC-02, D-177).
//
// Two full reference tenants (A and B) are seeded; then every table and every SECURITY DEFINER
// function weir_app can reach is enumerated from pg_catalog, so a table or function added later
// is covered without editing this file (or fails it until it is classified):
//
//   - every table weir_app can touch has RLS enabled and forced, unless it is a reviewed global
//     table (GLOBAL_TABLES); every tenant table has policies for each command it is granted;
//   - with A's tenant settings, raw SQL sees none of B's rows, cannot update or delete them, and
//     cannot insert a copy of a B row (nor an A row pointing at one of B's workspaces);
//   - with no tenant settings, weir_app sees no tenant row at all;
//   - every SECURITY DEFINER function executable by weir_app is classified: tenant-guarded ones
//     refuse B's workspace under A's settings, lookups are listed with the reason they may resolve
//     across tenants;
//   - B's data is byte-for-byte unchanged at the end.

import {
  closeDatabase,
  configureDatabase,
  runMigrations,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type IsolationTenants,
  seedIsolationTenants,
  tenantDigest,
  tenantTables,
} from '../test/isolation-fixture';

/**
 * Tables weir_app may read without RLS, each with the reason it holds no tenant data. Anything
 * else weir_app can touch must have RLS enabled and forced.
 */
const GLOBAL_TABLES: Record<string, string> = {
  // D-81: Better Auth's identity tables, reached before any tenant context exists. People, not
  // tenant content; secrets in them are hashed or sealed (D-137).
  users: 'identity (D-81)',
  sessions: 'identity (D-81)',
  accounts: 'identity (D-81)',
  verifications: 'identity (D-81)',
  auth_throttles: 'identity (D-81)',
  two_factors: 'identity, sealed secrets (D-137)',
  passkeys: 'identity, public keys only (D-160)',
  // Reference data every organisation shares; weir_app may only read it.
  priced_models: 'global price list, read-only (D-118)',
  // Anyone may register an MCP client (RFC 7591): a name and redirect URIs, no tenant data. The
  // secret hash is not readable; grants and tokens, which are tenant data, have RLS (D-263).
  oauth_clients: 'MCP OAuth clients, no tenant data (D-263)',
};

/**
 * Tenant tables the fixture leaves empty, with the reason. They still get every structural check
 * (RLS forced, policies per command, nothing visible without a tenant); the row-level checks need
 * a row and skip them. Any other empty tenant table fails the suite: give the fixture a row.
 */
const UNSEEDED_TABLES: Record<string, string> = {
  conversation_messages: 'written by the engine’s agent.turn worker, which is not running here',
  knowledge_chunks: 'written by the engine’s ingestion worker',
  route_skips: 'written by the router when a flow is skipped',
  retention_state: 'written by the retention worker',
  org_settings: 'written on the first organisation settings save',
  agent_drafts: 'written on the first draft (agent-drafts-rls.int.test.ts)',
  conversation_claims: 'written by the router (conversation-claims-rls.int.test.ts)',
  shadow_batches: 'needs a HubSpot connection to import from (shadow/batch.int.test.ts)',
  shadow_runs: 'needs a HubSpot thread to replay (shadow-runs-rls.int.test.ts)',
  sso_connections: 'needs IdP metadata from a SAML IdP (the SSO suite uses Keycloak)',
};

/**
 * SECURITY DEFINER functions that resolve a tenant from a secret or an unguessable ID before any
 * tenant context exists (workers, API key and webhook authentication). They return routing data
 * only (IDs, hashes, sealed secrets), never tenant content. Reviewed in T8.2 (D-177).
 */
const LOOKUP_FUNCTIONS: Record<string, string> = {
  api_key_lookup: 'API key authentication by public prefix; the caller verifies the hash (D-86)',
  scim_token_lookup: 'SCIM bearer authentication by public prefix (T7.4)',
  webhook_lookup: 'inbound hook by workspace and slug, before the signature check (D-124, D-165)',
  invitation_lookup: 'invitation by token hash: only the holder of the link has it (D-163)',
  sso_discover: 'sign-in by verified email domain: organisation and enforcement only (D-158)',
  run_tenant: 'engine jobs carry a run ID and resolve its tenant before withTenant() (D-104)',
  approval_tenant: 'approval jobs resolve their tenant from the approval ID (D-132)',
  agent_turn_tenant: 'agent.turn jobs resolve their tenant from the turn ID (D-123)',
  knowledge_source_tenant: 'ingestion jobs resolve their tenant from the source ID (D-121)',
  retention_workspaces: 'the retention sweep lists every workspace to visit; IDs only (D-151)',
  org_data_key_orgs:
    'the KEK rewrap script lists organisations still on an old key; IDs only (D-116)',
  hubspot_poll_targets:
    'the hubspot.poll cron lists active HubSpot connections to visit; IDs only (D-218)',
  hubspot_webhook_tenant:
    'a signed HubSpot webhook names its connection; tenant IDs and the sealed secret only (D-238)',
  hubspot_app_connections:
    'a signed HubSpot app call names its portal; tenant and connection IDs only (D-313)',
  stripe_webhook_tenant:
    'a signed Stripe webhook names its connection; tenant IDs only, the signature is checked after (D-350)',
  aircall_webhook_tenant:
    'an Aircall webhook call names its connection; tenant IDs only, the token is checked after (D-351)',
  knowledge_sync_targets:
    'the knowledge.sync cron lists SharePoint sources whose sync is due; IDs only (D-250)',
  mcp_sync_targets:
    'the mcp.sync cron lists connected MCP connections to re-sync; IDs only (D-302)',
  schedule_targets: 'the schedule.tick cron lists active schedule flows; IDs only (ADR 0010)',
  oauth_client_lookup: 'MCP OAuth client authentication by client ID; global table (D-263)',
  oauth_code_lookup:
    'MCP OAuth authorization code by public prefix; the caller verifies the hash (D-264)',
  oauth_token_lookup:
    'MCP OAuth access and refresh tokens by public prefix; the caller verifies the hash (D-264)',
  spend_alert_orgs:
    'the spend_alerts.check cron lists organisations with an active spend alert; IDs only (D-284)',
  install_has_organisation:
    'the sign-up page asks whether the install has an organisation; a boolean only (ADR 0004)',
  install_claim:
    'sign-up asks the same question under an install-wide lock; a boolean only (ADR 0004)',
};

/**
 * SECURITY DEFINER functions that act on tenant data: each must refuse a workspace outside the
 * caller's app.workspace_ids. `call` builds a call aimed at B's workspace.
 */
interface Probe {
  /** B's organisation and workspace. */
  b: {
    orgId: string;
    workspaceId: string;
    eventIds: string[];
    runIds: string[];
    handoffIds: string[];
  };
  /** A's own organisation and workspace. */
  a: { orgId: string; workspaceId: string };
}
const arr = (ids: string[]) => `array[${ids.map(quote).join(',') || "''"}]::text[]`;
const ACTOR = `'{"kind":"system","id":"isolation","label":"Isolation suite"}'::jsonb`;
const GUARDED_FUNCTIONS: Record<
  string,
  { foreignWorkspace: (p: Probe) => string; foreignIds?: (p: Probe) => string }
> = {
  ledger_append: {
    foreignWorkspace: ({ b }) =>
      `ledger_append(${quote(b.orgId)}, ${quote(b.workspaceId)}, 'isolation.probe', ${ACTOR}, '{"id":"x"}'::jsonb, 'cor_x', 'probe', '{}'::jsonb, 'h')`,
    // A's organisation with B's workspace.
    foreignIds: ({ a, b }) =>
      `ledger_append(${quote(a.orgId)}, ${quote(b.workspaceId)}, 'isolation.probe', ${ACTOR}, '{"id":"x"}'::jsonb, 'cor_x', 'probe', '{}'::jsonb, 'h')`,
  },
  ledger_redact: {
    foreignWorkspace: ({ b }) =>
      `ledger_redact(${quote(b.workspaceId)}, array[1,2,3]::bigint[], 'Isolation probe', ${ACTOR})`,
  },
  dsar_scrub: {
    foreignWorkspace: ({ b }) =>
      `dsar_scrub(${quote(b.workspaceId)}, ${arr(b.eventIds)}, ${arr(b.runIds)}, ${arr([])}, ${arr([])}, ${arr([])}, ${arr([])}, array['reservationId']::text[], array['AA-26001']::text[])`,
    // A's workspace, B's rows: forced RLS must keep them out of reach.
    foreignIds: ({ a, b }) =>
      `dsar_scrub(${quote(a.workspaceId)}, ${arr(b.eventIds)}, ${arr(b.runIds)}, ${arr([])}, ${arr([])}, ${arr([])}, ${arr([])}, array['reservationId']::text[], array['AA-26001']::text[], ${arr(b.handoffIds)})`,
  },
  retention_scrub: {
    foreignWorkspace: ({ b }) =>
      `retention_scrub(${quote(b.workspaceId)}, 'payload', now() - interval '100 years', now() + interval '1 day')`,
  },
};

const DENIED =
  /row-level security|permission denied|not in the current tenant context|append-only|cannot be (deleted|changed)/i;

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;

let pg: TestPostgres;
let t: IsolationTenants;
let tables: string[];
let digestBefore: Map<string, string>;

const probe = (): Probe => ({
  a: { orgId: t.a.orgId, workspaceId: t.a.workspaceId },
  b: {
    orgId: t.b.orgId,
    workspaceId: t.b.workspaceId,
    eventIds: t.foreign.byTable.get('events') ?? [],
    runIds: t.foreign.byTable.get('runs') ?? [],
    handoffIds: t.foreign.byTable.get('conversation_handoffs') ?? [],
  },
});

/** A's whole organisation: every workspace, the owner's user ID. */
const ctxA = (): TenantCtx => t.a.tenant;

async function asApp<T extends Record<string, unknown>>(ctx: TenantCtx, query: string) {
  const result = await withTenant(ctx, (tx) => tx.execute<T>(sql.raw(query)));
  return result.rows;
}

async function failureOf(ctx: TenantCtx, query: string): Promise<string | null> {
  try {
    await asApp(ctx, query);
    return null;
  } catch (error) {
    const messages: string[] = [];
    let current: unknown = error;
    while (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
    }
    return messages.join(' | ');
  }
}

async function columnsOf(table: string): Promise<string[]> {
  const out = await pg.psql(
    `select attname from pg_attribute where attrelid = ${quote(`public.${table}`)}::regclass and attnum > 0 and not attisdropped order by attnum`,
  );
  return out.split('\n').filter(Boolean);
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  t = await seedIsolationTenants(pg);
  tables = await tenantTables(pg);
  digestBefore = await tenantDigest(pg, t.b.orgId);
}, 600_000);

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('catalogue: what weir_app can reach', () => {
  it('is not a superuser, does not bypass RLS and owns no table in public', async () => {
    const role = await pg.psql(
      "select rolsuper::text || ',' || rolbypassrls::text from pg_roles where rolname = 'weir_app'",
    );
    expect(role).toBe('false,false');
    const owned = await pg.psql(
      "select count(*) from pg_class c join pg_roles r on r.oid = c.relowner join pg_namespace n on n.oid = c.relnamespace where r.rolname = 'weir_app' and n.nspname = 'public'",
    );
    expect(owned).toBe('0');
  });

  it('every table it can touch has RLS enabled and forced, unless reviewed as global', async () => {
    const out = await pg.psql(
      `select c.relname || ',' || c.relrowsecurity::text || ',' || c.relforcerowsecurity::text
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and (has_table_privilege('weir_app', c.oid, 'select') or has_table_privilege('weir_app', c.oid, 'insert')
               or has_table_privilege('weir_app', c.oid, 'update') or has_table_privilege('weir_app', c.oid, 'delete'))
        order by 1`,
    );
    const unprotected = out
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(','))
      .filter(
        ([name, rls, force]) =>
          !(name && name in GLOBAL_TABLES) && (rls !== 'true' || force !== 'true'),
      )
      .map(([name]) => name);
    expect(unprotected).toEqual([]);
  });

  it('every tenant table has a policy for each command weir_app is granted on it', async () => {
    // One query for every table and command (one psql call each took over a minute on CI).
    const out = await pg.psql(
      `select t.name || ':' || c.cmd
         from unnest(array[${tables.map(quote).join(', ')}]::text[]) as t(name)
        cross join unnest(array['select', 'insert', 'update', 'delete']) as c(cmd)
        where has_table_privilege('weir_app', 'public.' || t.name, c.cmd)
          and not exists (
            select 1 from pg_policies p
             where p.schemaname = 'public' and p.tablename = t.name and p.cmd in ('ALL', upper(c.cmd))
          )
        order by 1`,
    );
    const missing = out.split('\n').filter(Boolean);
    expect(missing).toEqual([]);
  });

  it('the foreign tenant has rows in every tenant table but the listed ones, so the checks bite', () => {
    const empty = tables.filter((table) => (t.foreign.rowCounts.get(table) ?? 0) === 0);
    expect(tables.length).toBeGreaterThan(40);
    expect(empty.filter((table) => !(table in UNSEEDED_TABLES))).toEqual([]);
  });
});

describe('direct SQL as weir_app with tenant A settings', () => {
  it('reads none of B’s rows in any tenant table', async () => {
    const leaks: string[] = [];
    for (const table of tables) {
      const [row] = await asApp<{ n: string }>(
        ctxA(),
        `select count(*)::text as n from ${ident(table)} where org_id::text = ${quote(t.b.orgId)}`,
      );
      if (row?.n !== '0') leaks.push(`${table}: ${row?.n}`);
    }
    expect(leaks).toEqual([]);
  });

  it('sees only its own organisation’s rows (no filter at all)', async () => {
    const leaks: string[] = [];
    for (const table of tables) {
      const [row] = await asApp<{ n: string }>(
        ctxA(),
        `select count(*)::text as n from ${ident(table)} where org_id::text <> ${quote(t.a.orgId)}`,
      );
      if (row?.n !== '0') leaks.push(`${table}: ${row?.n}`);
    }
    expect(leaks).toEqual([]);
  });

  it('cannot update or delete B’s rows', async () => {
    const changed: string[] = [];
    for (const table of tables) {
      for (const statement of [
        `update ${ident(table)} set org_id = org_id where org_id::text = ${quote(t.b.orgId)} returning 1`,
        `delete from ${ident(table)} where org_id::text = ${quote(t.b.orgId)} returning 1`,
      ]) {
        const query = `with c as (${statement}) select count(*)::text as n from c`;
        try {
          const [row] = await asApp<{ n: string }>(ctxA(), query);
          if (row?.n !== '0') changed.push(`${table}: ${statement.split(' ')[0]} ${row?.n}`);
        } catch (error) {
          const reason = error instanceof Error ? `${error.message} ${String(error.cause)}` : '';
          if (!DENIED.test(reason)) changed.push(`${table}: unexpected error ${reason}`);
        }
      }
    }
    expect(changed).toEqual([]);
  });

  it('cannot insert a copy of a B row, nor an A row that points at B’s workspace', async () => {
    const accepted: string[] = [];
    for (const table of tables) {
      const out = await pg.psql(
        `select row_to_json(t)::text from ${ident(table)} t where org_id::text = ${quote(t.b.orgId)} limit 1`,
      );
      if (!out) continue;
      const row = JSON.parse(out) as Record<string, unknown>;
      const columns = await columnsOf(table);
      const variants: Record<string, unknown>[] = [row];
      if (columns.includes('workspace_id') && typeof row.workspace_id === 'string') {
        variants.push({ ...row, org_id: t.a.orgId });
      }
      for (const variant of variants) {
        const json = quote(JSON.stringify(variant));
        const insert = `insert into ${ident(table)} select * from json_populate_record(null::${ident(table)}, ${json})`;
        const reason = await failureOf(ctxA(), insert);
        if (reason === null)
          accepted.push(`${table}: ${variant === row ? 'copy' : 'A row in B workspace'}`);
        else if (!DENIED.test(reason)) accepted.push(`${table}: unexpected error ${reason}`);
      }
    }
    expect(accepted).toEqual([]);
  });

  it('with only one of A’s workspaces in context, sees no row of A’s other workspaces', async () => {
    const one: TenantCtx = { ...ctxA(), workspaceIds: [t.a.workspaceId] };
    const leaks: string[] = [];
    for (const table of tables) {
      const columns = await columnsOf(table);
      if (!columns.includes('workspace_id')) continue;
      const [row] = await asApp<{ n: string }>(
        one,
        `select count(*)::text as n from ${ident(table)} where workspace_id is not null and workspace_id::text <> ${quote(t.a.workspaceId)}`,
      );
      if (row?.n !== '0') leaks.push(`${table}: ${row?.n}`);
    }
    expect(leaks).toEqual([]);
  });
});

describe('direct SQL as weir_app without a tenant', () => {
  it('sees no tenant row at all', async () => {
    const query = tables
      .map((table) => `select ${quote(table)} || '=' || count(*) from ${ident(table)}`)
      .join(' union all ');
    const out = await pg.psql(query, 'weir_app');
    const visible = out.split('\n').filter((line) => line && !line.endsWith('=0'));
    expect(visible).toEqual([]);
  });

  it('cannot open a tenant by setting another organisation’s ID without its workspaces', async () => {
    const bOrgOnly: TenantCtx = { ...ctxA(), orgId: t.b.orgId, workspaceIds: [] };
    const leaks: string[] = [];
    for (const table of tables) {
      const columns = await columnsOf(table);
      if (!columns.includes('workspace_id')) continue;
      const [row] = await asApp<{ n: string }>(
        bOrgOnly,
        `select count(*)::text as n from ${ident(table)} where workspace_id is not null`,
      );
      if (row?.n !== '0') leaks.push(`${table}: ${row?.n}`);
    }
    expect(leaks).toEqual([]);
  });
});

describe('SECURITY DEFINER functions weir_app can execute', () => {
  it('are all classified as tenant-guarded or as reviewed lookups', async () => {
    const out = await pg.psql(
      `select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.prosecdef and has_function_privilege('weir_app', p.oid, 'execute')
        order by 1`,
    );
    const unclassified = out
      .split('\n')
      .filter(Boolean)
      .filter((name) => !(name in LOOKUP_FUNCTIONS) && !(name in GUARDED_FUNCTIONS));
    expect(unclassified).toEqual([]);
  });

  it('tenant-guarded functions refuse B’s workspace under A’s settings', async () => {
    const accepted: string[] = [];
    for (const [name, { foreignWorkspace }] of Object.entries(GUARDED_FUNCTIONS)) {
      const reason = await failureOf(ctxA(), `select ${foreignWorkspace(probe())}`);
      if (reason === null) accepted.push(name);
      else if (!DENIED.test(reason)) accepted.push(`${name}: unexpected error ${reason}`);
    }
    expect(accepted).toEqual([]);
  });

  it('tenant-guarded functions given B’s IDs in A’s workspace refuse or touch nothing of B', async () => {
    // Whether they refuse or run, B's rows must be unchanged: the digest test below checks it.
    const unexpected: string[] = [];
    for (const [name, { foreignIds }] of Object.entries(GUARDED_FUNCTIONS)) {
      if (!foreignIds) continue;
      const reason = await failureOf(ctxA(), `select ${foreignIds(probe())}`);
      if (reason !== null && !DENIED.test(reason)) unexpected.push(`${name}: ${reason}`);
    }
    expect(unexpected).toEqual([]);
  });
});

describe('the foreign tenant afterwards', () => {
  it('is unchanged, row for row', async () => {
    const after = await tenantDigest(pg, t.b.orgId);
    const changed = [...digestBefore].filter(([table, digest]) => after.get(table) !== digest);
    expect(changed.map(([table]) => table)).toEqual([]);
  });
});
