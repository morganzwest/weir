CREATE TABLE "scim_group_members" (
	"group_id" text NOT NULL,
	"member_id" text NOT NULL,
	"org_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scim_group_members_pkey" PRIMARY KEY("group_id","member_id"),
	CONSTRAINT "scim_group_members_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$')
);
--> statement-breakpoint
CREATE TABLE "scim_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"display_name" text NOT NULL,
	"external_id" text,
	"role" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scim_groups_id_check" CHECK ("id" ~ '^grp_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "scim_groups_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "scim_groups_display_name_check" CHECK (length("scim_groups"."display_name") between 1 and 255),
	CONSTRAINT "scim_groups_external_id_check" CHECK (length("scim_groups"."external_id") between 1 and 255),
	CONSTRAINT "scim_groups_role_check" CHECK ("scim_groups"."role" is null or "scim_groups"."role" in ('admin', 'builder', 'approver', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "scim_identities" (
	"member_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"external_id" text,
	"user_name" text NOT NULL,
	"provisioned" boolean DEFAULT true NOT NULL,
	"user_created" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scim_identities_member_id_check" CHECK ("member_id" ~ '^mem_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "scim_identities_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "scim_identities_external_id_check" CHECK (length("scim_identities"."external_id") between 1 and 255)
);
--> statement-breakpoint
CREATE TABLE "scim_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"prefix" text NOT NULL,
	"secret_hash" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_by" text,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scim_tokens_id_check" CHECK ("id" ~ '^sct_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "scim_tokens_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "scim_tokens_prefix_check" CHECK ("prefix" ~ '^scim_[A-Za-z0-9_-]{7}$'),
	CONSTRAINT "scim_tokens_secret_hash_check" CHECK ("secret_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "scim_tokens_status_check" CHECK ("scim_tokens"."status" in ('active', 'revoked')),
	CONSTRAINT "scim_tokens_revoked_check" CHECK (("scim_tokens"."status" = 'revoked') = ("scim_tokens"."revoked_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "scim_group_members" ADD CONSTRAINT "scim_group_members_group_id_scim_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."scim_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_group_members" ADD CONSTRAINT "scim_group_members_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_group_members" ADD CONSTRAINT "scim_group_members_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_groups" ADD CONSTRAINT "scim_groups_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_identities" ADD CONSTRAINT "scim_identities_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_identities" ADD CONSTRAINT "scim_identities_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_tokens" ADD CONSTRAINT "scim_tokens_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scim_tokens" ADD CONSTRAINT "scim_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scim_group_members_member_idx" ON "scim_group_members" USING btree ("member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "scim_groups_display_name_unique" ON "scim_groups" USING btree ("org_id",lower("display_name"));--> statement-breakpoint
CREATE UNIQUE INDEX "scim_groups_external_id_unique" ON "scim_groups" USING btree ("org_id","external_id") WHERE "scim_groups"."external_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "scim_identities_user_name_unique" ON "scim_identities" USING btree ("org_id","user_name");--> statement-breakpoint
CREATE UNIQUE INDEX "scim_identities_external_id_unique" ON "scim_identities" USING btree ("org_id","external_id") WHERE "scim_identities"."external_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "scim_tokens_prefix_unique" ON "scim_tokens" USING btree ("prefix");--> statement-breakpoint
CREATE INDEX "scim_tokens_org_id_idx" ON "scim_tokens" USING btree ("org_id","created_at");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (FR-13, SEC-01, ADR 0003, D-86, D-158, BUILD_PLAN T7.4).
--
-- All four tables are tenant tables with RLS on app.org_id. Authenticating a SCIM request needs
-- one cross-tenant read before the organisation is known: the token row for the bearer secret's
-- prefix. That goes through scim_token_lookup() (SECURITY DEFINER, owned by conduit_owner, as
-- api_key_lookup in 0004), which returns at most the one row with that exact prefix.
--
-- Rollback (expand-only, D-59: the previous release ignores the tables and the function), as
-- conduit_owner:
--   drop function scim_token_lookup(text);
--   drop table scim_group_members; drop table scim_groups; drop table scim_identities;
--   drop table scim_tokens;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Rolling back stops provisioning (the IdP gets 401); memberships SCIM created stay.
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER scim_tokens_set_updated_at BEFORE UPDATE ON scim_tokens
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER scim_identities_set_updated_at BEFORE UPDATE ON scim_identities
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER scim_groups_set_updated_at BEFORE UPDATE ON scim_groups
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

ALTER TABLE scim_tokens ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE scim_tokens FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY scim_tokens_tenant ON scim_tokens
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE scim_identities ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE scim_identities FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY scim_identities_tenant ON scim_identities
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE scim_groups ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE scim_groups FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY scim_groups_tenant ON scim_groups
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE scim_group_members ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE scim_group_members FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY scim_group_members_tenant ON scim_group_members
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

-- scim_token_lookup() sets app.scim_token_prefix for its own duration only; this policy lets the
-- owner role, and no other, read the one row with that exact prefix.
CREATE POLICY scim_tokens_lookup ON scim_tokens FOR SELECT TO conduit_owner
  USING (prefix = nullif(current_setting('app.scim_token_prefix', true), ''));--> statement-breakpoint

CREATE FUNCTION scim_token_lookup(p_prefix text)
  RETURNS TABLE (id text, org_id text, secret_hash text, status text, expires_at timestamptz)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_prefix IS NULL OR p_prefix !~ '^scim_[A-Za-z0-9_-]{7}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.scim_token_prefix', p_prefix, true);
  RETURN QUERY
    SELECT t.id, t.org_id, t.secret_hash, t.status, t.expires_at
      FROM scim_tokens t
     WHERE t.prefix = p_prefix;
  PERFORM set_config('app.scim_token_prefix', '', true);
END;
$$;--> statement-breakpoint

-- Grants. The token hash is readable only through scim_token_lookup(); prefix, hash and expiry
-- are fixed at creation, so the application updates only the lifecycle columns. Tokens are
-- revoked, never deleted by the application (the ledger refers to them).
REVOKE ALL ON scim_tokens FROM PUBLIC;--> statement-breakpoint
GRANT SELECT (id, org_id, prefix, status, expires_at, last_used_at, created_by, revoked_at,
              created_at, updated_at)
  ON scim_tokens TO conduit_app;--> statement-breakpoint
GRANT INSERT ON scim_tokens TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, revoked_at, last_used_at) ON scim_tokens TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION scim_token_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION scim_token_lookup(text) TO conduit_app;--> statement-breakpoint

REVOKE ALL ON scim_identities FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON scim_identities TO conduit_app;--> statement-breakpoint
REVOKE ALL ON scim_groups FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON scim_groups TO conduit_app;--> statement-breakpoint
REVOKE ALL ON scim_group_members FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON scim_group_members TO conduit_app;
