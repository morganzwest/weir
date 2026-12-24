-- MCP tool policies (D-223 to D-227): per enabled connector tool, response redaction, locked
-- arguments, a cache time for read-only tools and call limits, as mcp_tools.policy (jsonb,
-- mcpToolPolicySchema; '{}' is none). redaction_keys holds one random key per workspace, sealed by
-- the vault, that redaction hashes are keyed with (values can be matched, not read). Call limits
-- are token buckets in rate_buckets under the keys mcp_minute:<contract id> and
-- mcp_day:<contract id>; a day bucket holds up to 100,000 tokens.
--
-- Rollback (expand-only), as weir_owner:
--   drop table redaction_keys; alter table mcp_tools drop column policy;
--   delete from rate_buckets where key like 'mcp_%';
--   alter table rate_buckets drop constraint rate_buckets_key_check,
--     drop constraint rate_buckets_tokens_check,
--     add constraint rate_buckets_key_check check ("key" ~
--       '^(workspace|(api_key|agent|webhook|channel):[a-z]+_[0-7][0-9a-hjkmnp-tv-z]{25})$'),
--     add constraint rate_buckets_tokens_check check (tokens >= 0 and tokens <= 6000);
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the policy column turns every policy off (results are no longer redacted); dropping
-- redaction_keys changes every future hash. No event, run or ledger entry is affected.

CREATE TABLE "redaction_keys" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"key_enc" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "redaction_keys_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "redaction_keys_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "redaction_keys_key_enc_check" CHECK ("key_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("key_enc") <= 4096)
);
--> statement-breakpoint
ALTER TABLE "rate_buckets" DROP CONSTRAINT "rate_buckets_key_check";--> statement-breakpoint
ALTER TABLE "rate_buckets" DROP CONSTRAINT "rate_buckets_tokens_check";--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "policy" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "redaction_keys" ADD CONSTRAINT "redaction_keys_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "redaction_keys" ADD CONSTRAINT "redaction_keys_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "redaction_keys_org_id_idx" ON "redaction_keys" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_policy_check" CHECK (jsonb_typeof("mcp_tools"."policy") = 'object' and length("mcp_tools"."policy"::text) <= 65536);--> statement-breakpoint
ALTER TABLE "rate_buckets" ADD CONSTRAINT "rate_buckets_key_check" CHECK ("key" ~ '^(workspace|(api_key|agent|webhook|channel|mcp_minute|mcp_day):[a-z]+_[0-7][0-9a-hjkmnp-tv-z]{25})$');--> statement-breakpoint
ALTER TABLE "rate_buckets" ADD CONSTRAINT "rate_buckets_tokens_check" CHECK ("rate_buckets"."tokens" >= 0 and "rate_buckets"."tokens" <= 100000);--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE redaction_keys ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE redaction_keys FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY redaction_keys_tenant ON redaction_keys
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A workspace's key is created once and never changes (a new key would change every
-- hash), so weir_app may only read and insert it. Policies are saved from Developers > Connections.
REVOKE ALL ON redaction_keys FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON redaction_keys TO weir_app;--> statement-breakpoint
GRANT UPDATE (policy) ON mcp_tools TO weir_app;--> statement-breakpoint

COMMENT ON COLUMN mcp_tools.policy IS
  'D-223 to D-227: response redaction, locked arguments, cache seconds and call limits (mcpToolPolicySchema).';--> statement-breakpoint
COMMENT ON TABLE redaction_keys IS
  'D-223: per-workspace key for redaction hashes, sealed by the vault (purpose redaction-key:<workspace id>).';
