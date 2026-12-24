-- Aircall connections and actions (D-351).
--
-- aircall_connections: an Aircall company a workspace receives call and contact events from. The
-- API ID and token are sealed together in credentials_enc (aircall-connection:<id>); Weir's own
-- Aircall webhook is webhook_id, and the token Aircall puts in each payload is sealed in
-- webhook_token_enc (aircall-webhook:<id>). triggers are the Weir events it publishes.
-- aircall_actions: the built-in actions an admin turned on, each with its connector contract,
-- like hubspot_actions (0056, D-243); contracts are deprecated, never deleted.
-- aircall_webhook_tenant() finds the tenant of a connection named in a webhook URL before the
-- token is checked (IDs only), as hubspot_webhook_tenant() does (0055).
--
-- Rollback (expand-only), as weir_owner:
--   drop function aircall_webhook_tenant(text); drop table aircall_actions, aircall_connections;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "aircall_actions" (
	"connection_id" text NOT NULL,
	"action" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"contract_id" text,
	"risk_override" text,
	"require_approval" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "aircall_actions_pkey" PRIMARY KEY("connection_id","action"),
	CONSTRAINT "aircall_actions_connection_id_check" CHECK ("connection_id" ~ '^acn_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_actions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_actions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_actions_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_actions_action_check" CHECK ("action" in ('comment_call', 'tag_call', 'upsert_contact', 'insight_card')),
	CONSTRAINT "aircall_actions_risk_override_check" CHECK ("aircall_actions"."risk_override" is null or "aircall_actions"."risk_override" in ('low', 'medium', 'high')),
	CONSTRAINT "aircall_actions_enabled_check" CHECK (not "aircall_actions"."enabled" or "aircall_actions"."contract_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "aircall_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"company_name" text,
	"credentials_enc" text NOT NULL,
	"webhook_id" text,
	"webhook_token_enc" text,
	"triggers" text[] DEFAULT array['aircall.call.missed', 'aircall.call.ended', 'aircall.voicemail.left', 'aircall.call.tagged', 'aircall.contact.created']::text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_webhook_at" timestamp with time zone,
	"last_error" text,
	"action_prefix" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "aircall_connections_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "aircall_connections_id_check" CHECK ("id" ~ '^acn_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_connections_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_connections_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_connections_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "aircall_connections_name_check" CHECK (length("aircall_connections"."name") between 3 and 100),
	CONSTRAINT "aircall_connections_company_name_check" CHECK (coalesce(length("aircall_connections"."company_name"), 0) <= 200),
	CONSTRAINT "aircall_connections_credentials_enc_check" CHECK ("credentials_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("credentials_enc") <= 8192),
	CONSTRAINT "aircall_connections_webhook_check" CHECK (("webhook_id" is null and "webhook_token_enc" is null) or ("webhook_id" ~ '^[A-Za-z0-9-]{1,64}$' and "webhook_token_enc" is not null and "webhook_token_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("webhook_token_enc") <= 8192)),
	CONSTRAINT "aircall_connections_triggers_check" CHECK (cardinality("triggers") <= 5 and "triggers" <@ array['aircall.call.missed', 'aircall.call.ended', 'aircall.voicemail.left', 'aircall.call.tagged', 'aircall.contact.created']::text[]),
	CONSTRAINT "aircall_connections_status_check" CHECK ("aircall_connections"."status" in ('active', 'paused', 'failed')),
	CONSTRAINT "aircall_connections_last_error_check" CHECK (coalesce(length("aircall_connections"."last_error"), 0) <= 300),
	CONSTRAINT "aircall_connections_action_prefix_check" CHECK ("action_prefix" is null or "action_prefix" ~ '^[a-z][a-z0-9_]{1,30}$')
);
--> statement-breakpoint
ALTER TABLE "aircall_actions" ADD CONSTRAINT "aircall_actions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aircall_actions" ADD CONSTRAINT "aircall_actions_connection_fk" FOREIGN KEY ("connection_id","workspace_id") REFERENCES "public"."aircall_connections"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aircall_actions" ADD CONSTRAINT "aircall_actions_contract_fk" FOREIGN KEY ("contract_id","workspace_id") REFERENCES "public"."contracts"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aircall_actions" ADD CONSTRAINT "aircall_actions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aircall_connections" ADD CONSTRAINT "aircall_connections_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aircall_connections" ADD CONSTRAINT "aircall_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "aircall_connections" ADD CONSTRAINT "aircall_connections_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "aircall_actions_contract_unique" ON "aircall_actions" USING btree ("contract_id");--> statement-breakpoint
CREATE INDEX "aircall_actions_org_id_idx" ON "aircall_actions" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "aircall_connections_workspace_name_unique" ON "aircall_connections" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "aircall_connections_workspace_action_prefix_unique" ON "aircall_connections" USING btree ("workspace_id","action_prefix");--> statement-breakpoint
CREATE INDEX "aircall_connections_org_id_idx" ON "aircall_connections" USING btree ("org_id");;--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER aircall_connections_set_updated_at BEFORE UPDATE ON aircall_connections
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER aircall_actions_set_updated_at BEFORE UPDATE ON aircall_actions
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE aircall_connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE aircall_connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY aircall_connections_tenant ON aircall_connections
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY aircall_connections_webhook_tenant ON aircall_connections FOR SELECT TO weir_owner
  USING (current_setting('app.aircall_webhook', true) = 'on');--> statement-breakpoint
ALTER TABLE aircall_actions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE aircall_actions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY aircall_actions_tenant ON aircall_actions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- The tenant of a connection that has a webhook, for the api's POST /v1/hooks/aircall/{id} before
-- the token is checked; IDs only (the token is then read in withTenant()).
CREATE FUNCTION aircall_webhook_tenant(p_connection_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_connection_id IS NULL OR p_connection_id !~ '^acn_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.aircall_webhook', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id FROM aircall_connections c
    WHERE c.id = p_connection_id AND c.webhook_token_enc IS NOT NULL;
  PERFORM set_config('app.aircall_webhook', '', true);
END;
$$;--> statement-breakpoint

COMMENT ON COLUMN aircall_connections.credentials_enc IS
  'D-351: the Aircall API ID and token as JSON, sealed by the vault for aircall-connection:<id>; never selected for display.';--> statement-breakpoint
COMMENT ON COLUMN aircall_connections.webhook_token_enc IS
  'D-351: the token Aircall puts in each payload of Weir''s webhook, sealed for aircall-webhook:<id>; never selected for display.';--> statement-breakpoint
COMMENT ON TABLE aircall_actions IS
  'D-351: actions of an Aircall connection; each one turned on has a connector contract. No values are stored.';--> statement-breakpoint

-- Grants. A connection's tenant and creator are fixed (another Aircall company is another
-- connection); everything else changes through Developers > Integrations, and the api records
-- the last webhook call. An action's identity (connection, action, tenant) is fixed.
REVOKE ALL ON aircall_connections FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON aircall_connections TO weir_app;--> statement-breakpoint
GRANT UPDATE (name, company_name, credentials_enc, webhook_id, webhook_token_enc, triggers, status,
  last_webhook_at, last_error, action_prefix)
  ON aircall_connections TO weir_app;--> statement-breakpoint
REVOKE ALL ON aircall_actions FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON aircall_actions TO weir_app;--> statement-breakpoint
GRANT UPDATE (enabled, contract_id, risk_override, require_approval)
  ON aircall_actions TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION aircall_webhook_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION aircall_webhook_tenant(text) TO weir_app;
