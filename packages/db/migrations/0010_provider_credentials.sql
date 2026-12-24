CREATE TABLE "org_data_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"version" integer NOT NULL,
	"kek_provider" text NOT NULL,
	"kek_key_ref" text NOT NULL,
	"kek_key_version" text,
	"wrapped_key" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_data_keys_id_check" CHECK ("id" ~ '^dek_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "org_data_keys_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "org_data_keys_version_check" CHECK ("org_data_keys"."version" between 1 and 1000000),
	CONSTRAINT "org_data_keys_kek_provider_check" CHECK ("org_data_keys"."kek_provider" in ('local-file', 'aws-kms', 'gcp-kms', 'azure-keyvault', 'vault-transit')),
	CONSTRAINT "org_data_keys_kek_key_ref_check" CHECK (length("org_data_keys"."kek_key_ref") between 1 and 2048),
	CONSTRAINT "org_data_keys_wrapped_key_check" CHECK ("wrapped_key" ~ '^[A-Za-z0-9+/]+={0,2}$' and length("wrapped_key") <= 8192),
	CONSTRAINT "org_data_keys_status_check" CHECK ("org_data_keys"."status" in ('active', 'retired')),
	CONSTRAINT "org_data_keys_retired_check" CHECK (("org_data_keys"."status" = 'retired') = ("org_data_keys"."retired_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "org_settings" (
	"org_id" text PRIMARY KEY NOT NULL,
	"fallback_provider" text,
	"fallback_model" text,
	"currency" text DEFAULT 'GBP' NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_settings_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "org_settings_updated_by_check" CHECK ("updated_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "org_settings_fallback_check" CHECK (("fallback_provider" is null) = ("fallback_model" is null)
        and ("fallback_provider" is null or "fallback_provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure'))
        and ("fallback_model" is null or length("fallback_model") between 1 and 100)),
	CONSTRAINT "org_settings_currency_check" CHECK ("org_settings"."currency" in ('GBP'))
);
--> statement-breakpoint
CREATE TABLE "provider_credentials" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'disconnected' NOT NULL,
	"encrypted_key" text,
	"key_hint" text,
	"routing" text,
	"endpoint" text,
	"connected_by" text,
	"connected_at" timestamp with time zone,
	"disconnected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_credentials_id_check" CHECK ("id" ~ '^pcr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "provider_credentials_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "provider_credentials_connected_by_check" CHECK ("connected_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "provider_credentials_provider_check" CHECK ("provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure')),
	CONSTRAINT "provider_credentials_status_check" CHECK ("provider_credentials"."status" in ('connected', 'disconnected')),
	CONSTRAINT "provider_credentials_routing_check" CHECK ("provider_credentials"."routing" is null or "provider_credentials"."routing" in ('eu', 'uk', 'default')),
	CONSTRAINT "provider_credentials_encrypted_key_check" CHECK ("encrypted_key" is null or ("encrypted_key" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("encrypted_key") <= 8192)),
	CONSTRAINT "provider_credentials_key_hint_check" CHECK ("provider_credentials"."key_hint" is null or length("provider_credentials"."key_hint") between 1 and 20),
	CONSTRAINT "provider_credentials_connected_check" CHECK (("status" = 'connected') = ("encrypted_key" is not null)
        and ("encrypted_key" is null) = ("key_hint" is null)
        and ("encrypted_key" is null) = ("routing" is null)),
	CONSTRAINT "provider_credentials_endpoint_check" CHECK (case when "provider" = 'azure'
        then ("status" = 'disconnected' or "endpoint" is not null)
          and ("endpoint" is null or "endpoint" ~ '^https://[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?\.(openai|cognitiveservices)\.azure\.com$')
        else "endpoint" is null end)
);
--> statement-breakpoint
ALTER TABLE "org_data_keys" ADD CONSTRAINT "org_data_keys_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_settings" ADD CONSTRAINT "org_settings_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "org_settings" ADD CONSTRAINT "org_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_credentials" ADD CONSTRAINT "provider_credentials_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "org_data_keys_org_version_unique" ON "org_data_keys" USING btree ("org_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "org_data_keys_one_active" ON "org_data_keys" USING btree ("org_id") WHERE "org_data_keys"."status" = 'active';--> statement-breakpoint
CREATE INDEX "org_data_keys_kek_idx" ON "org_data_keys" USING btree ("kek_provider","kek_key_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_credentials_org_provider_unique" ON "provider_credentials" USING btree ("org_id","provider");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §10 `provider_credentials`, `org_settings`; FR-48, FR-121,
-- SEC-01, SEC-03, ADR 0002 §4, D-21, D-116). The generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores all three tables), as
-- conduit_owner:
--   drop function org_data_key_orgs(text, text); drop function conduit_org_data_keys_guard();
--   drop table provider_credentials; drop table org_settings; drop table org_data_keys;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping org_data_keys makes every cv2 secret unreadable (connections and provider keys must be
-- entered again); the previous release only reads cv1, so roll back before cv2 values exist or
-- accept re-entering them. Ledger entries remain.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER provider_credentials_set_updated_at BEFORE UPDATE ON provider_credentials
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER org_settings_set_updated_at BEFORE UPDATE ON org_settings
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER org_data_keys_set_updated_at BEFORE UPDATE ON org_data_keys
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- A retired data key never becomes active again, and a re-wrap keeps the same key: only its
-- wrapping (KEK provider, reference, version, wrapped bytes) and the active-to-retired step change.
CREATE FUNCTION conduit_org_data_keys_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    RAISE EXCEPTION 'A retired data key cannot be reactivated.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER org_data_keys_guard BEFORE UPDATE ON org_data_keys
  FOR EACH ROW EXECUTE FUNCTION conduit_org_data_keys_guard();--> statement-breakpoint

-- Row level security: organisation-scoped (no workspace column).
ALTER TABLE provider_credentials ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE provider_credentials FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY provider_credentials_tenant ON provider_credentials
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE org_settings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE org_settings FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY org_settings_tenant ON org_settings
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE org_data_keys ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE org_data_keys FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY org_data_keys_tenant ON org_data_keys
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint
-- Read-only, for org_data_key_orgs() below (it sets app.dek_sweep for the length of one query).
-- Rows hold wrapped keys only, which are useless without the KEK.
CREATE POLICY org_data_keys_sweep ON org_data_keys FOR SELECT
  USING (current_setting('app.dek_sweep', true) = 'on');--> statement-breakpoint

-- The organisations whose data keys a KEK other than (p_provider, p_key_ref) wrapped, for the
-- re-wrap sweep after a KEK change (`pnpm vault:rewrap`, ADR 0002 §4). Returns IDs only; every
-- re-wrap then runs in withTenant() for that organisation. Pattern as api_key_lookup() (0004).
CREATE FUNCTION org_data_key_orgs(p_provider text, p_key_ref text)
  RETURNS TABLE (org_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.dek_sweep', 'on', true);
  RETURN QUERY
    SELECT DISTINCT k.org_id
      FROM org_data_keys k
     WHERE NOT (k.kek_provider = p_provider AND k.kek_key_ref = p_key_ref)
     ORDER BY k.org_id;
  PERFORM set_config('app.dek_sweep', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Provider rows are kept on disconnect (the key is cleared), settings rows are upserted,
-- data keys are inserted, retired and re-wrapped. Nothing here is deleted by the application:
-- an organisation's rows go with the organisation (ON DELETE CASCADE, crypto-shredding).
REVOKE ALL ON provider_credentials, org_settings, org_data_keys FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON provider_credentials TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, encrypted_key, key_hint, routing, endpoint, connected_by, connected_at, disconnected_at)
  ON provider_credentials TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT ON org_settings TO conduit_app;--> statement-breakpoint
GRANT UPDATE (fallback_provider, fallback_model, updated_by) ON org_settings TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT ON org_data_keys TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, retired_at, kek_provider, kek_key_ref, kek_key_version, wrapped_key)
  ON org_data_keys TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION org_data_key_orgs(text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION org_data_key_orgs(text, text) TO conduit_app;
