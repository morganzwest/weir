-- OAuth 2.1 for Weir's own workspace MCP server (SPEC FR-111, SEC-04, D-263 to D-266).
--
-- oauth_clients: MCP clients that registered themselves (RFC 7591) before any tenant is known.
-- Global, no tenant data: a name, redirect URIs and, for confidential clients, the SHA-256 of the
-- client secret. oauth_grants: one person's consent for one client in one workspace, with its
-- authorization code (hash and prefix only) and PKCE challenge. oauth_tokens: the grant's access
-- and refresh tokens (hash and prefix only). The three lookup functions below resolve a client,
-- a code or a token before the tenant is known, as api_key_lookup does (0004).
--
-- Rollback (expand-only, D-59: the previous release ignores the tables and functions), as
-- weir_owner:
--   drop function oauth_client_lookup(text), oauth_code_lookup(text), oauth_token_lookup(text);
--   drop table oauth_tokens, oauth_grants, oauth_clients;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Rolling back disconnects every OAuth MCP client (they get 401); API keys keep working.

CREATE TABLE "oauth_clients" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" text[] NOT NULL,
	"auth_method" text NOT NULL,
	"secret_hash" text,
	"grant_types" text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_clients_id_check" CHECK ("id" ~ '^ocl_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_clients_name_check" CHECK (length("oauth_clients"."name") between 1 and 100),
	CONSTRAINT "oauth_clients_redirect_uris_check" CHECK (cardinality("oauth_clients"."redirect_uris") between 1 and 10 and length(array_to_string("oauth_clients"."redirect_uris", ' ')) <= 20000),
	CONSTRAINT "oauth_clients_auth_method_check" CHECK ("oauth_clients"."auth_method" in ('none', 'client_secret_post', 'client_secret_basic')),
	CONSTRAINT "oauth_clients_secret_check" CHECK (("auth_method" = 'none') = ("secret_hash" is null) and ("secret_hash" is null or "secret_hash" ~ '^[0-9a-f]{64}$')),
	CONSTRAINT "oauth_clients_grant_types_check" CHECK ("oauth_clients"."grant_types" <@ array['authorization_code', 'refresh_token']::text[] and 'authorization_code' = any("oauth_clients"."grant_types"))
);
--> statement-breakpoint
CREATE TABLE "oauth_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"client_id" text NOT NULL,
	"user_id" text NOT NULL,
	"scopes" text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"code_prefix" text NOT NULL,
	"code_hash" text NOT NULL,
	"code_challenge" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_expires_at" timestamp with time zone NOT NULL,
	"code_used_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"revoked_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_grants_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "oauth_grants_id_check" CHECK ("id" ~ '^ogr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_grants_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_grants_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_grants_client_id_check" CHECK ("client_id" ~ '^ocl_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_grants_user_id_check" CHECK ("user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_grants_revoked_by_check" CHECK ("revoked_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_grants_scopes_check" CHECK (cardinality("oauth_grants"."scopes") >= 1 and "oauth_grants"."scopes" <@ array['contracts:call']::text[]),
	CONSTRAINT "oauth_grants_status_check" CHECK ("oauth_grants"."status" in ('active', 'revoked')),
	CONSTRAINT "oauth_grants_revoked_check" CHECK (("oauth_grants"."status" = 'revoked') = ("oauth_grants"."revoked_at" is not null)),
	CONSTRAINT "oauth_grants_code_prefix_check" CHECK ("code_prefix" ~ '^wac_[0-9a-hjkmnp-tv-z]{8}$'),
	CONSTRAINT "oauth_grants_code_hash_check" CHECK ("code_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "oauth_grants_code_challenge_check" CHECK ("code_challenge" ~ '^[A-Za-z0-9_-]{43}$'),
	CONSTRAINT "oauth_grants_redirect_uri_check" CHECK (length("oauth_grants"."redirect_uri") between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "oauth_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"grant_id" text NOT NULL,
	"kind" text NOT NULL,
	"prefix" text NOT NULL,
	"secret_hash" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_tokens_id_check" CHECK ("id" ~ '^otk_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_tokens_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_tokens_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_tokens_grant_id_check" CHECK ("grant_id" ~ '^ogr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "oauth_tokens_kind_check" CHECK ("oauth_tokens"."kind" in ('access', 'refresh')),
	CONSTRAINT "oauth_tokens_prefix_check" CHECK (("kind" = 'access' and "prefix" ~ '^wat_[0-9a-hjkmnp-tv-z]{8}$') or ("kind" = 'refresh' and "prefix" ~ '^wrt_[0-9a-hjkmnp-tv-z]{8}$')),
	CONSTRAINT "oauth_tokens_secret_hash_check" CHECK ("secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "oauth_tokens_status_check" CHECK ("oauth_tokens"."status" in ('active', 'rotated', 'revoked')),
	CONSTRAINT "oauth_tokens_rotated_check" CHECK ("oauth_tokens"."status" <> 'rotated' or "oauth_tokens"."kind" = 'refresh')
);
--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_revoked_by_users_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_grants" ADD CONSTRAINT "oauth_grants_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD CONSTRAINT "oauth_tokens_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD CONSTRAINT "oauth_tokens_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD CONSTRAINT "oauth_tokens_grant_fk" FOREIGN KEY ("grant_id","workspace_id") REFERENCES "public"."oauth_grants"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_grants_code_prefix_unique" ON "oauth_grants" USING btree ("code_prefix");--> statement-breakpoint
CREATE INDEX "oauth_grants_workspace_idx" ON "oauth_grants" USING btree ("workspace_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "oauth_grants_org_id_idx" ON "oauth_grants" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "oauth_grants_client_idx" ON "oauth_grants" USING btree ("client_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_tokens_prefix_unique" ON "oauth_tokens" USING btree ("prefix");--> statement-breakpoint
CREATE INDEX "oauth_tokens_grant_idx" ON "oauth_tokens" USING btree ("grant_id","kind","status");--> statement-breakpoint
CREATE INDEX "oauth_tokens_org_id_idx" ON "oauth_tokens" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SEC-01, SEC-04, D-86, D-263, D-264).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER oauth_clients_set_updated_at BEFORE UPDATE ON oauth_clients
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER oauth_grants_set_updated_at BEFORE UPDATE ON oauth_grants
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER oauth_tokens_set_updated_at BEFORE UPDATE ON oauth_tokens
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped. oauth_clients holds no tenant
-- data (anyone on the internet may register a client, RFC 7591), so it has no RLS; weir_app may
-- insert and read everything but the secret hash.
ALTER TABLE oauth_grants ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE oauth_grants FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY oauth_grants_tenant ON oauth_grants
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE oauth_tokens ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE oauth_tokens FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY oauth_tokens_tenant ON oauth_tokens
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- The lookup functions below (SECURITY DEFINER, owned by weir_owner) set one of these settings for
-- their own duration only; each policy lets the owner role, and no other, read the one row with
-- that exact prefix or ID. weir_app can set the same settings but the policies do not apply to it.
CREATE POLICY oauth_grants_code_lookup ON oauth_grants FOR SELECT TO weir_owner
  USING (code_prefix = nullif(current_setting('app.oauth_code_prefix', true), ''));--> statement-breakpoint
CREATE POLICY oauth_grants_token_lookup ON oauth_grants FOR SELECT TO weir_owner
  USING (id = nullif(current_setting('app.oauth_grant_id', true), ''));--> statement-breakpoint
CREATE POLICY oauth_tokens_lookup ON oauth_tokens FOR SELECT TO weir_owner
  USING (prefix = nullif(current_setting('app.oauth_token_prefix', true), ''));--> statement-breakpoint

-- A registered client with its secret hash, for the token and revocation endpoints. Malformed IDs
-- return nothing without touching the table.
CREATE FUNCTION oauth_client_lookup(p_id text)
  RETURNS TABLE (id text, name text, redirect_uris text[], auth_method text, secret_hash text,
                 grant_types text[])
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_id IS NULL OR p_id !~ '^ocl_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT c.id, c.name, c.redirect_uris, c.auth_method, c.secret_hash, c.grant_types
      FROM oauth_clients c
     WHERE c.id = p_id;
END;
$$;--> statement-breakpoint

-- The grant an authorization code belongs to, from any tenant, with the code's hash the caller
-- compares in constant time.
CREATE FUNCTION oauth_code_lookup(p_prefix text)
  RETURNS TABLE (id text, org_id text, workspace_id text, client_id text, user_id text,
                 scopes text[], status text, code_hash text, code_challenge text,
                 redirect_uri text, code_expires_at timestamptz, code_used_at timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_prefix IS NULL OR p_prefix !~ '^wac_[0-9a-hjkmnp-tv-z]{8}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.oauth_code_prefix', p_prefix, true);
  RETURN QUERY
    SELECT g.id, g.org_id, g.workspace_id, g.client_id, g.user_id, g.scopes, g.status,
           g.code_hash, g.code_challenge, g.redirect_uri, g.code_expires_at, g.code_used_at
      FROM oauth_grants g
     WHERE g.code_prefix = p_prefix;
  PERFORM set_config('app.oauth_code_prefix', '', true);
END;
$$;--> statement-breakpoint

-- An access or refresh token with its grant, from any tenant, with the token's hash the caller
-- compares in constant time.
CREATE FUNCTION oauth_token_lookup(p_prefix text)
  RETURNS TABLE (id text, org_id text, workspace_id text, grant_id text, kind text,
                 secret_hash text, status text, expires_at timestamptz, grant_status text,
                 client_id text, user_id text, scopes text[])
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_grant text;
BEGIN
  IF p_prefix IS NULL OR p_prefix !~ '^w[ar]t_[0-9a-hjkmnp-tv-z]{8}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.oauth_token_prefix', p_prefix, true);
  SELECT t.grant_id INTO v_grant FROM oauth_tokens t WHERE t.prefix = p_prefix;
  PERFORM set_config('app.oauth_grant_id', coalesce(v_grant, ''), true);
  RETURN QUERY
    SELECT t.id, t.org_id, t.workspace_id, t.grant_id, t.kind, t.secret_hash, t.status,
           t.expires_at, g.status, g.client_id, g.user_id, g.scopes
      FROM oauth_tokens t
      JOIN oauth_grants g ON g.id = t.grant_id AND g.workspace_id = t.workspace_id
     WHERE t.prefix = p_prefix;
  PERFORM set_config('app.oauth_token_prefix', '', true);
  PERFORM set_config('app.oauth_grant_id', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Hashes are readable only through the lookup functions. A client is never changed or
-- deleted by the application (grants refer to it). A grant's tenant, client, person, scopes and
-- code are fixed; only its lifecycle changes, and it is revoked, never deleted (the ledger refers
-- to it). Tokens are fixed but for their status; expired ones are deleted when their grant issues
-- new ones.
REVOKE ALL ON oauth_clients FROM PUBLIC;--> statement-breakpoint
GRANT SELECT (id, name, redirect_uris, auth_method, grant_types, created_at, updated_at)
  ON oauth_clients TO weir_app;--> statement-breakpoint
GRANT INSERT ON oauth_clients TO weir_app;--> statement-breakpoint
REVOKE ALL ON oauth_grants FROM PUBLIC;--> statement-breakpoint
GRANT SELECT (id, org_id, workspace_id, client_id, user_id, scopes, status, code_prefix,
              code_challenge, redirect_uri, code_expires_at, code_used_at, last_used_at,
              revoked_at, revoked_by, created_at, updated_at)
  ON oauth_grants TO weir_app;--> statement-breakpoint
GRANT INSERT ON oauth_grants TO weir_app;--> statement-breakpoint
GRANT UPDATE (status, code_used_at, last_used_at, revoked_at, revoked_by)
  ON oauth_grants TO weir_app;--> statement-breakpoint
REVOKE ALL ON oauth_tokens FROM PUBLIC;--> statement-breakpoint
GRANT SELECT (id, org_id, workspace_id, grant_id, kind, prefix, status, expires_at, created_at,
              updated_at)
  ON oauth_tokens TO weir_app;--> statement-breakpoint
GRANT INSERT, DELETE ON oauth_tokens TO weir_app;--> statement-breakpoint
GRANT UPDATE (status) ON oauth_tokens TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_client_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION oauth_client_lookup(text) TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_code_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION oauth_code_lookup(text) TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION oauth_token_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION oauth_token_lookup(text) TO weir_app;--> statement-breakpoint

COMMENT ON TABLE oauth_clients IS 'MCP clients registered through RFC 7591 (D-263). Global, no tenant data.';--> statement-breakpoint
COMMENT ON TABLE oauth_grants IS 'One person''s consent for one MCP client in one workspace, with its authorization code (D-263, D-265).';--> statement-breakpoint
COMMENT ON TABLE oauth_tokens IS 'Access and refresh tokens of an MCP OAuth grant, hash and prefix only (D-264).';
