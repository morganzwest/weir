CREATE TABLE "api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"secret_hash" text NOT NULL,
	"scopes" text[] NOT NULL,
	"contract_names" text[],
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by" text,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_id_check" CHECK ("id" ~ '^key_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "api_keys_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "api_keys_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "api_keys_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "api_keys_revoked_by_check" CHECK ("revoked_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "api_keys_name_check" CHECK (length("api_keys"."name") between 1 and 100),
	CONSTRAINT "api_keys_prefix_check" CHECK ("prefix" ~ '^cdt_[0-9a-hjkmnp-tv-z]{8}$'),
	CONSTRAINT "api_keys_secret_hash_check" CHECK ("secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "api_keys_scopes_check" CHECK (cardinality("scopes") >= 1 and "scopes" <@ array['events:write', 'contracts:call', 'runs:read', 'runs:write', 'approvals:write', 'ledger:read']::text[]),
	CONSTRAINT "api_keys_contract_names_check" CHECK ("api_keys"."contract_names" is null or cardinality("api_keys"."contract_names") >= 1),
	CONSTRAINT "api_keys_status_check" CHECK ("api_keys"."status" in ('active', 'revoked')),
	CONSTRAINT "api_keys_revoked_check" CHECK (("api_keys"."status" = 'revoked') = ("api_keys"."revoked_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "api_keys_prefix_unique" ON "api_keys" USING btree ("prefix");--> statement-breakpoint
CREATE INDEX "api_keys_workspace_idx" ON "api_keys" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "api_keys_org_id_idx" ON "api_keys" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-110, SEC-01, SEC-04, §10, D-39, D-41,
-- D-86). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the table and the
-- function), as conduit_owner:
--   drop function api_key_lookup(text); drop table api_keys;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping api_keys invalidates every issued key: integrations then get 401 until new keys exist.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER api_keys_set_updated_at BEFORE UPDATE ON api_keys
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE api_keys FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY api_keys_tenant ON api_keys
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- D-86: authenticating a request needs the key row before the tenant is known. api_key_lookup()
-- (below, SECURITY DEFINER, owned by conduit_owner) sets app.api_key_prefix for its own duration
-- only, and this policy lets the owner role, and no other, read the one row with that exact
-- prefix. conduit_app can set the same setting but the policy does not apply to it.
CREATE POLICY api_keys_lookup ON api_keys FOR SELECT TO conduit_owner
  USING (prefix = nullif(current_setting('app.api_key_prefix', true), ''));--> statement-breakpoint

-- Returns the key with this prefix, from any tenant, with the hash the caller compares in
-- constant time. Malformed prefixes return nothing without touching the table. The setting is
-- cleared before the function returns (an error aborts the whole transaction instead), so it
-- never outlives the call. (A `SET app.api_key_prefix` clause would need a superuser.)
CREATE FUNCTION api_key_lookup(p_prefix text)
  RETURNS TABLE (id text, org_id text, workspace_id text, secret_hash text, scopes text[],
                 status text, expires_at timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_prefix IS NULL OR p_prefix !~ '^cdt_[0-9a-hjkmnp-tv-z]{8}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.api_key_prefix', p_prefix, true);
  RETURN QUERY
    SELECT k.id, k.org_id, k.workspace_id, k.secret_hash, k.scopes, k.status, k.expires_at
      FROM api_keys k
     WHERE k.prefix = p_prefix;
  PERFORM set_config('app.api_key_prefix', '', true);
END;
$$;--> statement-breakpoint

-- Grants. The secret hash is readable only through api_key_lookup(): conduit_app selects every
-- other column. Prefix, hash, scopes, contract list and expiry are fixed at creation, so the
-- application updates only the lifecycle columns. Keys are revoked, never deleted (the ledger
-- refers to them).
REVOKE ALL ON api_keys FROM PUBLIC;--> statement-breakpoint
GRANT SELECT (id, org_id, workspace_id, name, prefix, scopes, contract_names, expires_at,
              last_used_at, status, created_by, revoked_at, revoked_by, created_at, updated_at)
  ON api_keys TO conduit_app;--> statement-breakpoint
GRANT INSERT ON api_keys TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, revoked_at, revoked_by, last_used_at) ON api_keys TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION api_key_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION api_key_lookup(text) TO conduit_app;
