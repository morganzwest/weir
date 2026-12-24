// Migration runner (SEC-01: migrations run as weir_owner).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase, ownerDatabase } from './client';
import { migrationsFolder, runMigrations } from './migrate';

/** Migrations in the drizzle-kit journal, so adding one does not break this test. */
const journalEntries = (
  JSON.parse(readFileSync(join(migrationsFolder, 'meta', '_journal.json'), 'utf8')) as {
    entries: unknown[];
  }
).entries.length;

describe('runMigrations', () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres(); // roles only, no tables yet
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('refuses to run as any role other than weir_owner', async () => {
    await expect(runMigrations(pg.appUrl)).rejects.toThrow(/must run as weir_owner/);
    await expect(runMigrations(pg.superuserUrl)).rejects.toThrow(/must run as weir_owner/);
  });

  it('creates the tables owned by weir_owner and is safe to run twice', async () => {
    await runMigrations(pg.ownerUrl);
    await runMigrations(pg.ownerUrl);
    const { rows } = await ownerDatabase().$client.query<{ tablename: string; tableowner: string }>(
      "select tablename, tableowner from pg_tables where schemaname = 'public' order by tablename",
    );
    expect(rows).toEqual([
      { tablename: 'accounts', tableowner: 'weir_owner' },
      { tablename: 'agent_contracts', tableowner: 'weir_owner' },
      { tablename: 'agent_drafts', tableowner: 'weir_owner' },
      { tablename: 'agent_knowledge', tableowner: 'weir_owner' },
      { tablename: 'agent_previews', tableowner: 'weir_owner' },
      { tablename: 'agent_subscriptions', tableowner: 'weir_owner' },
      { tablename: 'agent_test_cases', tableowner: 'weir_owner' },
      { tablename: 'agent_test_results', tableowner: 'weir_owner' },
      { tablename: 'agent_test_runs', tableowner: 'weir_owner' },
      { tablename: 'agent_test_suites', tableowner: 'weir_owner' },
      { tablename: 'agent_turns', tableowner: 'weir_owner' },
      { tablename: 'agent_versions', tableowner: 'weir_owner' },
      { tablename: 'agent_voices', tableowner: 'weir_owner' },
      { tablename: 'agents', tableowner: 'weir_owner' },
      { tablename: 'aircall_actions', tableowner: 'weir_owner' },
      { tablename: 'aircall_connections', tableowner: 'weir_owner' },
      { tablename: 'alert_preferences', tableowner: 'weir_owner' },
      { tablename: 'api_keys', tableowner: 'weir_owner' },
      { tablename: 'approvals', tableowner: 'weir_owner' },
      { tablename: 'auth_throttles', tableowner: 'weir_owner' },
      { tablename: 'connections', tableowner: 'weir_owner' },
      { tablename: 'contract_versions', tableowner: 'weir_owner' },
      { tablename: 'contracts', tableowner: 'weir_owner' },
      { tablename: 'conversation_claims', tableowner: 'weir_owner' },
      { tablename: 'conversation_handoffs', tableowner: 'weir_owner' },
      { tablename: 'conversation_messages', tableowner: 'weir_owner' },
      { tablename: 'decision_engines', tableowner: 'weir_owner' },
      { tablename: 'events', tableowner: 'weir_owner' },
      { tablename: 'flow_triggers', tableowner: 'weir_owner' },
      { tablename: 'flow_versions', tableowner: 'weir_owner' },
      { tablename: 'flows', tableowner: 'weir_owner' },
      { tablename: 'handoff_settings', tableowner: 'weir_owner' },
      { tablename: 'hubspot_actions', tableowner: 'weir_owner' },
      { tablename: 'hubspot_connections', tableowner: 'weir_owner' },
      { tablename: 'invitations', tableowner: 'weir_owner' },
      { tablename: 'invoices', tableowner: 'weir_owner' },
      { tablename: 'knowledge_chunks', tableowner: 'weir_owner' },
      { tablename: 'knowledge_documents', tableowner: 'weir_owner' },
      { tablename: 'knowledge_sharepoint', tableowner: 'weir_owner' },
      { tablename: 'knowledge_sources', tableowner: 'weir_owner' },
      { tablename: 'ledger_entries', tableowner: 'weir_owner' },
      { tablename: 'mcp_connections', tableowner: 'weir_owner' },
      { tablename: 'mcp_tools', tableowner: 'weir_owner' },
      { tablename: 'member_covers', tableowner: 'weir_owner' },
      { tablename: 'members', tableowner: 'weir_owner' },
      { tablename: 'notification_targets', tableowner: 'weir_owner' },
      { tablename: 'notifications', tableowner: 'weir_owner' },
      { tablename: 'oauth_clients', tableowner: 'weir_owner' },
      { tablename: 'oauth_grants', tableowner: 'weir_owner' },
      { tablename: 'oauth_tokens', tableowner: 'weir_owner' },
      { tablename: 'org_data_keys', tableowner: 'weir_owner' },
      { tablename: 'org_settings', tableowner: 'weir_owner' },
      { tablename: 'organisations', tableowner: 'weir_owner' },
      { tablename: 'passkeys', tableowner: 'weir_owner' },
      { tablename: 'policies', tableowner: 'weir_owner' },
      { tablename: 'priced_models', tableowner: 'weir_owner' },
      { tablename: 'provider_credentials', tableowner: 'weir_owner' },
      { tablename: 'push_subscriptions', tableowner: 'weir_owner' },
      { tablename: 'rate_buckets', tableowner: 'weir_owner' },
      { tablename: 'redaction_keys', tableowner: 'weir_owner' },
      { tablename: 'retention_state', tableowner: 'weir_owner' },
      { tablename: 'route_skips', tableowner: 'weir_owner' },
      { tablename: 'runs', tableowner: 'weir_owner' },
      { tablename: 'scim_group_members', tableowner: 'weir_owner' },
      { tablename: 'scim_groups', tableowner: 'weir_owner' },
      { tablename: 'scim_identities', tableowner: 'weir_owner' },
      { tablename: 'scim_tokens', tableowner: 'weir_owner' },
      { tablename: 'sessions', tableowner: 'weir_owner' },
      { tablename: 'setup_guides', tableowner: 'weir_owner' },
      { tablename: 'shadow_batches', tableowner: 'weir_owner' },
      { tablename: 'shadow_runs', tableowner: 'weir_owner' },
      { tablename: 'spend_alert_rules', tableowner: 'weir_owner' },
      { tablename: 'spend_daily', tableowner: 'weir_owner' },
      { tablename: 'sso_connections', tableowner: 'weir_owner' },
      { tablename: 'sso_domains', tableowner: 'weir_owner' },
      { tablename: 'steps', tableowner: 'weir_owner' },
      { tablename: 'stripe_actions', tableowner: 'weir_owner' },
      { tablename: 'stripe_connections', tableowner: 'weir_owner' },
      { tablename: 'subject_keys', tableowner: 'weir_owner' },
      { tablename: 'two_factors', tableowner: 'weir_owner' },
      { tablename: 'usage_counters', tableowner: 'weir_owner' },
      { tablename: 'users', tableowner: 'weir_owner' },
      { tablename: 'verifications', tableowner: 'weir_owner' },
      { tablename: 'webhook_deliveries', tableowner: 'weir_owner' },
      { tablename: 'webhooks', tableowner: 'weir_owner' },
      { tablename: 'workspaces', tableowner: 'weir_owner' },
    ]);
    const applied = await ownerDatabase().$client.query(
      'select hash from drizzle.__drizzle_migrations',
    );
    expect(applied.rowCount).toBe(journalEntries);
  });

  it('grants weir_app exactly select, insert, update and delete on tenant tables (ledger: select only, FR-91)', async () => {
    const { rows } = await ownerDatabase().$client.query<{
      table_name: string;
      privileges: string;
    }>(
      `select table_name, string_agg(privilege_type, ',' order by privilege_type) as privileges
         from information_schema.role_table_grants
        where grantee = 'weir_app' group by table_name order by table_name`,
    );
    const all = 'DELETE,INSERT,SELECT,UPDATE';
    expect(rows).toEqual([
      { table_name: 'accounts', privileges: all },
      // Grants are inserted and deleted, never updated (FR-32, D-115).
      { table_name: 'agent_contracts', privileges: 'DELETE,INSERT,SELECT' },
      // D-322: one draft per agent; UPDATE per column; publish and discard delete it
      // (agent-drafts-rls.int.test.ts).
      { table_name: 'agent_drafts', privileges: 'DELETE,INSERT,SELECT' },
      // Knowledge and subscriptions are inserted and deleted, never updated (FR-40, D-120).
      { table_name: 'agent_knowledge', privileges: 'DELETE,INSERT,SELECT' },
      // D-232: preview usage rows are written once and never changed (voices-rls.int.test.ts).
      { table_name: 'agent_previews', privileges: 'INSERT,SELECT' },
      { table_name: 'agent_subscriptions', privileges: 'DELETE,INSERT,SELECT' },
      // D-287: tests and results are deleted with their agent or by retention; UPDATE per column.
      { table_name: 'agent_test_cases', privileges: 'DELETE,INSERT,SELECT' },
      { table_name: 'agent_test_results', privileges: 'DELETE,INSERT,SELECT' },
      { table_name: 'agent_test_runs', privileges: 'DELETE,INSERT,SELECT' },
      // D-287: one row per agent, never deleted; UPDATE per column.
      { table_name: 'agent_test_suites', privileges: 'INSERT,SELECT' },
      // Never deleted; identity fixed by the router, outcome UPDATE per column (D-123).
      { table_name: 'agent_turns', privileges: 'INSERT,SELECT' },
      // D-261: versions are immutable, inserted and read only (agent-versions-rls.int.test.ts).
      { table_name: 'agent_versions', privileges: 'INSERT,SELECT' },
      // D-230: name and style UPDATE per column (voices-rls.int.test.ts).
      { table_name: 'agent_voices', privileges: 'DELETE,INSERT,SELECT' },
      // Soft delete only (D-12); UPDATE is granted per column (agents-rls.int.test.ts).
      { table_name: 'agents', privileges: 'INSERT,SELECT' },
      // D-351: connection, action and tenant fixed; UPDATE per column (aircall-rls.int.test.ts).
      { table_name: 'aircall_actions', privileges: 'DELETE,INSERT,SELECT' },
      // D-351: tenant fixed; UPDATE per column (aircall-rls.int.test.ts).
      { table_name: 'aircall_connections', privileges: 'DELETE,INSERT,SELECT' },
      // D-281: a member's own alert choices; UPDATE per column (alerts-rls.int.test.ts).
      { table_name: 'alert_preferences', privileges: 'INSERT,SELECT' },
      // Table-level INSERT only: SELECT and UPDATE are granted per column, never on the secret
      // hash, prefix or scopes (SEC-04, D-86); api-keys-rls.int.test.ts covers them.
      { table_name: 'api_keys', privileges: 'INSERT' },
      // Never deleted; only the decision and the SLA mark change, UPDATE per column
      // (approvals-rls.int.test.ts, D-132).
      { table_name: 'approvals', privileges: 'INSERT,SELECT' },
      { table_name: 'auth_throttles', privileges: all },
      // Base URL and tenant fixed; UPDATE per column for rotation (connections-rls.int.test.ts).
      { table_name: 'connections', privileges: 'DELETE,INSERT,SELECT' },
      // Published versions are immutable (FR-31).
      { table_name: 'contract_versions', privileges: 'INSERT,SELECT' },
      // Never deleted, name fixed; UPDATE is granted per column (contracts-rls.int.test.ts).
      { table_name: 'contracts', privileges: 'INSERT,SELECT' },
      // D-355: the router moves a claim (UPDATE per column) and a hand-off deletes it
      // (conversation-claims-rls.int.test.ts).
      { table_name: 'conversation_claims', privileges: 'DELETE,INSERT,SELECT' },
      // D-276: never deleted; only the give-back and delivery record change, UPDATE per column
      // (handoffs-rls.int.test.ts).
      { table_name: 'conversation_handoffs', privileges: 'INSERT,SELECT' },
      // One row per side-effect key; the retention scrub comes with T6.3 (D-106).
      { table_name: 'conversation_messages', privileges: 'INSERT,SELECT' },
      // D-307: a row means set up; turning off deletes it. D-309: the key and model change, UPDATE
      // per column (decision-engines-rls.int.test.ts).
      { table_name: 'decision_engines', privileges: 'DELETE,INSERT,SELECT' },
      // Events are immutable (golden rule 2, D-77).
      { table_name: 'events', privileges: 'INSERT,SELECT' },
      // The routing index is maintained by the flow service (T2.2).
      { table_name: 'flow_triggers', privileges: all },
      // Published versions are immutable (FR-66).
      { table_name: 'flow_versions', privileges: 'INSERT,SELECT' },
      // Soft delete only (D-12); UPDATE is granted per column (flows-rls.int.test.ts).
      { table_name: 'flows', privileges: 'INSERT,SELECT' },
      // D-275: one row per workspace, never deleted; UPDATE per column (handoffs-rls.int.test.ts).
      { table_name: 'handoff_settings', privileges: 'INSERT,SELECT' },
      // D-243: connection, action and tenant fixed; UPDATE per column (integrations-rls.int.test.ts).
      { table_name: 'hubspot_actions', privileges: 'DELETE,INSERT,SELECT' },
      // D-218: account and tenant fixed; UPDATE per column (integrations-rls.int.test.ts).
      { table_name: 'hubspot_connections', privileges: 'DELETE,INSERT,SELECT' },
      { table_name: 'invitations', privileges: all },
      // T7.9: manual invoice records, never deleted; UPDATE per column (billing-rls.int.test.ts).
      { table_name: 'invoices', privileges: 'INSERT,SELECT' },
      // Chunks are inserted and deleted, never updated (D-121).
      { table_name: 'knowledge_chunks', privileges: 'DELETE,INSERT,SELECT' },
      // Deleted with their source's removal; UPDATE per column; an upload's content never changes,
      // a synced file's may (trigger, D-12, D-121, D-250).
      { table_name: 'knowledge_documents', privileges: 'DELETE,INSERT,SELECT' },
      // D-250: tenant, Entra app and site fixed; UPDATE per column (knowledge-sharepoint-rls).
      { table_name: 'knowledge_sharepoint', privileges: 'DELETE,INSERT,SELECT' },
      // Soft delete only (D-12); UPDATE is granted per column (knowledge-rls.int.test.ts).
      { table_name: 'knowledge_sources', privileges: 'INSERT,SELECT' },
      { table_name: 'ledger_entries', privileges: 'SELECT' },
      // T7.10: URL, prefix and auth kind fixed; UPDATE per column (mcp-rls.int.test.ts).
      { table_name: 'mcp_connections', privileges: 'DELETE,INSERT,SELECT' },
      { table_name: 'mcp_tools', privileges: 'DELETE,INSERT,SELECT' },
      // D-280: covers end, never deleted; UPDATE per column (alerts-rls.int.test.ts).
      { table_name: 'member_covers', privileges: 'INSERT,SELECT' },
      { table_name: 'members', privileges: all },
      // D-219: tenant and kind fixed; UPDATE per column (integrations-rls.int.test.ts).
      { table_name: 'notification_targets', privileges: 'DELETE,INSERT,SELECT' },
      // Only the read mark changes, UPDATE per column; the retention sweep comes with T6.3
      // (notifications-rls.int.test.ts, D-29, D-133).
      { table_name: 'notifications', privileges: 'INSERT,SELECT' },
      // D-263, D-264: MCP OAuth. Table-level INSERT (and DELETE for expired tokens) only: SELECT
      // and UPDATE per column, never a hash (mcp-oauth-rls.int.test.ts).
      { table_name: 'oauth_clients', privileges: 'INSERT' },
      { table_name: 'oauth_grants', privileges: 'INSERT' },
      { table_name: 'oauth_tokens', privileges: 'DELETE,INSERT' },
      // Data keys are inserted, retired and re-wrapped, never deleted; UPDATE per column
      // (providers-rls.int.test.ts, D-116).
      { table_name: 'org_data_keys', privileges: 'INSERT,SELECT' },
      // One row per organisation; UPDATE per column (D-21).
      { table_name: 'org_settings', privileges: 'INSERT,SELECT' },
      { table_name: 'organisations', privileges: all },
      // Identity table (T7.2, D-37): WebAuthn public keys only.
      { table_name: 'passkeys', privileges: all },
      { table_name: 'policies', privileges: 'INSERT,SELECT,UPDATE' },
      // Global price list: prices change only through platform migrations (D-118).
      { table_name: 'priced_models', privileges: 'SELECT' },
      // Kept on disconnect with the key cleared; UPDATE per column (FR-121, D-116).
      { table_name: 'provider_credentials', privileges: 'INSERT,SELECT' },
      // D-282: one per browser; endpoint fixed, UPDATE per column (alerts-rls.int.test.ts).
      { table_name: 'push_subscriptions', privileges: 'DELETE,INSERT,SELECT' },
      // Gateway token buckets: tokens move, rows live as long as the workspace; UPDATE per column
      // (rate-buckets-rls.int.test.ts, D-131).
      { table_name: 'rate_buckets', privileges: 'INSERT,SELECT' },
      // D-223: one sealed key per workspace, created once, never updated or deleted
      // (redaction-keys-rls.int.test.ts).
      { table_name: 'redaction_keys', privileges: 'INSERT,SELECT' },
      // T6.3: retention sweep watermarks; UPDATE per column (retention-state-rls.int.test.ts).
      { table_name: 'retention_state', privileges: 'INSERT,SELECT' },
      // The router records skipped flows once (D-103).
      { table_name: 'route_skips', privileges: 'INSERT,SELECT' },
      // Never deleted (FR-69); UPDATE is granted per column (runs-rls.int.test.ts).
      { table_name: 'runs', privileges: 'INSERT,SELECT' },
      // T7.4: SCIM membership rows are inserted and deleted, never updated (scim-rls.int.test.ts).
      { table_name: 'scim_group_members', privileges: 'DELETE,INSERT,SELECT' },
      { table_name: 'scim_groups', privileges: all },
      { table_name: 'scim_identities', privileges: all },
      // Table-level INSERT only: SELECT and UPDATE per column, never the hash (ADR 0003, D-86).
      { table_name: 'scim_tokens', privileges: 'INSERT' },
      { table_name: 'sessions', privileges: all },
      // R4: setup guide choices, per member; UPDATE per column, never deleted (setup-guides-rls.int.test.ts).
      { table_name: 'setup_guides', privileges: 'INSERT,SELECT' },
      // D-320: identity and thread fixed; UPDATE per column; deleted by retention (shadow-runs-rls.int.test.ts).
      // D-323: identity and version fixed; UPDATE per column; deleted by retention
      // (shadow-runs-rls.int.test.ts).
      { table_name: 'shadow_batches', privileges: 'DELETE,INSERT,SELECT' },
      { table_name: 'shadow_runs', privileges: 'DELETE,INSERT,SELECT' },
      // D-284: tenant, workspace and agent fixed; UPDATE per column (spend-rls.int.test.ts).
      { table_name: 'spend_alert_rules', privileges: 'DELETE,INSERT,SELECT' },
      // D-283: derived rows, deleted and re-inserted by the roll-up, never updated.
      { table_name: 'spend_daily', privileges: 'DELETE,INSERT,SELECT' },
      // T7.3: SSO connection and domains (sso-rls.int.test.ts, D-158).
      { table_name: 'sso_connections', privileges: all },
      { table_name: 'sso_domains', privileges: all },
      // Never deleted (FR-69); UPDATE is granted per column (steps-rls.int.test.ts, D-104).
      { table_name: 'steps', privileges: 'INSERT,SELECT' },
      // D-350: connection, action and tenant fixed; UPDATE per column (stripe-rls.int.test.ts).
      { table_name: 'stripe_actions', privileges: 'DELETE,INSERT,SELECT' },
      // D-350: tenant and mode fixed; UPDATE per column (stripe-rls.int.test.ts).
      { table_name: 'stripe_connections', privileges: 'DELETE,INSERT,SELECT' },
      // T6.2: the DSAR subject index; only dsar_scrub() (owner) deletes (subject-keys-rls.int.test.ts).
      { table_name: 'subject_keys', privileges: 'INSERT,SELECT' },
      // Identity table (D-137): Better Auth's TOTP secrets and recovery codes, sealed.
      { table_name: 'two_factors', privileges: all },
      // T7.9: nightly usage counters, never deleted; UPDATE per column (billing-rls.int.test.ts).
      { table_name: 'usage_counters', privileges: 'INSERT,SELECT' },
      { table_name: 'users', privileges: all },
      { table_name: 'verifications', privileges: all },
      // T7.7: the replay guard; outcome and event UPDATE per column, pruned after 7 days (D-165).
      { table_name: 'webhook_deliveries', privileges: 'DELETE,INSERT,SELECT' },
      // Table-level INSERT only: SELECT and UPDATE per column, never the sealed secret (D-124);
      // webhooks-rls.int.test.ts covers them.
      { table_name: 'webhooks', privileges: 'INSERT' },
      { table_name: 'workspaces', privileges: all },
    ]);
  });

  it('refuses, naming it, a migration dated before a newer applied one instead of skipping it', async () => {
    await runMigrations(pg.ownerUrl);
    const owner = ownerDatabase().$client;
    // A database that applied a later migration first (another branch): 0036 is not recorded.
    const { rows } = await owner.query<{ id: number; hash: string; created_at: string }>(
      'select id, hash, created_at from drizzle.__drizzle_migrations order by created_at limit 1 offset 36',
    );
    const row = rows[0];
    if (!row) throw new Error('expected migration 0036 to be recorded');
    await owner.query('delete from drizzle.__drizzle_migrations where id = $1', [row.id]);
    try {
      await expect(runMigrations(pg.ownerUrl)).rejects.toThrow(/Migrations 0036 are not applied/);
    } finally {
      await owner.query(
        'insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)',
        [row.hash, row.created_at],
      );
    }
    await runMigrations(pg.ownerUrl);
  });
});
