CREATE TABLE "sso_connections" (
	"org_id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"idp_entity_id" text NOT NULL,
	"idp_sso_url" text NOT NULL,
	"idp_certificates" text[] NOT NULL,
	"metadata_url" text,
	"attribute_map" jsonb NOT NULL,
	"jit_enabled" boolean DEFAULT true NOT NULL,
	"jit_default_role" text DEFAULT 'viewer' NOT NULL,
	"break_glass_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sso_connections_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "sso_connections_jit_role_check" CHECK ("sso_connections"."jit_default_role" in ('viewer', 'approver', 'builder')),
	CONSTRAINT "sso_connections_certificates_check" CHECK (cardinality("sso_connections"."idp_certificates") between 1 and 3)
);
--> statement-breakpoint
CREATE TABLE "sso_domains" (
	"org_id" text NOT NULL,
	"domain" text NOT NULL,
	"verification_token" text NOT NULL,
	"verified_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sso_domains_pkey" PRIMARY KEY("org_id","domain"),
	CONSTRAINT "sso_domains_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "sso_domains_domain_check" CHECK ("sso_domains"."domain" ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$')
);
--> statement-breakpoint
ALTER TABLE "sso_connections" ADD CONSTRAINT "sso_connections_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_connections" ADD CONSTRAINT "sso_connections_break_glass_user_id_users_id_fk" FOREIGN KEY ("break_glass_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sso_domains" ADD CONSTRAINT "sso_domains_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sso_domains_verified_unique" ON "sso_domains" USING btree ("domain") WHERE "sso_domains"."verified_at" is not null;--> statement-breakpoint
CREATE INDEX "sso_domains_domain_idx" ON "sso_domains" USING btree ("domain");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (FR-12, D-03, D-38, D-158, ADR 0003, BUILD_PLAN T7.3).
--
-- sso_connections (one per organisation) and sso_domains are tenant tables with RLS on
-- app.org_id. Sign-in needs one cross-tenant read before anyone is known: which organisation, if
-- any, signs in a verified email domain with SSO. That goes through sso_discover() (SECURITY
-- DEFINER, owned by conduit_owner, as api_key_lookup in 0004, D-86), which returns at most one
-- row and only for a verified domain whose organisation has an enabled connection.
--
-- Rollback (expand-only, D-59: the previous release ignores the tables and the function), as
-- conduit_owner:
--   drop function sso_discover(text); drop table sso_domains; drop table sso_connections;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Rolling back disables SSO sign-in; members with passwords still sign in, and enforcement
-- (organisations.sso_enforced) should be switched off first so they are not refused.
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER sso_connections_set_updated_at BEFORE UPDATE ON sso_connections
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER sso_domains_set_updated_at BEFORE UPDATE ON sso_domains
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

ALTER TABLE sso_connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE sso_connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY sso_connections_tenant ON sso_connections
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE sso_domains ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE sso_domains FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY sso_domains_tenant ON sso_domains
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

-- sso_discover() sets app.sso_domain for its own duration only; this policy lets the owner role,
-- and no other, read the verified row for that exact domain.
CREATE POLICY sso_domains_discover ON sso_domains FOR SELECT TO conduit_owner
  USING (verified_at IS NOT NULL
         AND domain = nullif(current_setting('app.sso_domain', true), ''));--> statement-breakpoint

-- The organisation signing in this verified domain with an enabled connection, with its
-- enforcement flag and break-glass Owner. Finds the organisation through sso_domains_discover,
-- then reads the connection and organisation under that organisation's tenant policies, and
-- restores both settings before returning (an error aborts the whole transaction instead).
CREATE FUNCTION sso_discover(p_domain text)
  RETURNS TABLE (org_id text, enforced boolean, break_glass_user_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_org text;
  v_prev_org text := current_setting('app.org_id', true);
BEGIN
  IF p_domain IS NULL OR length(p_domain) > 253
     OR p_domain !~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.sso_domain', p_domain, true);
  SELECT d.org_id INTO v_org FROM sso_domains d
   WHERE d.domain = p_domain AND d.verified_at IS NOT NULL;
  PERFORM set_config('app.sso_domain', '', true);
  IF v_org IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('app.org_id', v_org, true);
  RETURN QUERY
    SELECT c.org_id, o.sso_enforced, c.break_glass_user_id
      FROM sso_connections c
      JOIN organisations o ON o.id = c.org_id
     WHERE c.org_id = v_org AND c.enabled;
  PERFORM set_config('app.org_id', coalesce(v_prev_org, ''), true);
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION sso_discover(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION sso_discover(text) TO conduit_app;--> statement-breakpoint

REVOKE ALL ON sso_connections FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON sso_connections TO conduit_app;--> statement-breakpoint
REVOKE ALL ON sso_domains FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON sso_domains TO conduit_app;
