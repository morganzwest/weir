-- Weir CLI sign-in (D-345, D-346): the first-party public client "Weir CLI", OAuth grants that
-- carry API key scopes for API v1, and the OS family and CLI version a sign-in reported (shown in
-- account settings and Developers). Numbered 0069 after the Stripe (0067) and Aircall (0068) lanes.
--
-- Rollback, as weir_owner (only once no grant holds a scope other than contracts:call):
--   delete from oauth_tokens where grant_id in (select id from oauth_grants where client_id = 'ocl_000000000000000000000000c1');
--   delete from oauth_grants where client_id = 'ocl_000000000000000000000000c1';
--   delete from oauth_clients where id = 'ocl_000000000000000000000000c1';
--   alter table oauth_grants drop constraint oauth_grants_scopes_check, drop column cli_os, drop column cli_version;
--   alter table oauth_grants add constraint oauth_grants_scopes_check check (cardinality("scopes") >= 1
--     and "scopes" <@ array['contracts:call']::text[]);
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Rolling back signs out every CLI session (401 on the next command); API keys keep working.

ALTER TABLE "oauth_grants" DROP CONSTRAINT "oauth_grants_scopes_check";--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD COLUMN "cli_os" text;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD COLUMN "cli_version" text;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_cli_os_check" CHECK ("oauth_grants"."cli_os" is null or "oauth_grants"."cli_os" in ('macos', 'windows', 'linux', 'other'));--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_cli_version_check" CHECK ("oauth_grants"."cli_version" is null or length("oauth_grants"."cli_version") between 1 and 32);--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_scopes_check" CHECK (cardinality("oauth_grants"."scopes") >= 1 and "oauth_grants"."scopes" <@ array['events:write', 'contracts:call', 'runs:read', 'runs:write', 'approvals:write', 'ledger:read', 'flows:read', 'flows:write', 'flows:publish']::text[]);--> statement-breakpoint
GRANT SELECT (cli_os, cli_version) ON oauth_grants TO weir_app;--> statement-breakpoint
INSERT INTO oauth_clients (id, name, redirect_uris, auth_method, secret_hash, grant_types)
VALUES ('ocl_000000000000000000000000c1', 'Weir CLI', array['http://127.0.0.1/callback'], 'none', NULL,
        array['authorization_code', 'refresh_token'])
ON CONFLICT (id) DO NOTHING;
