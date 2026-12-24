-- Stripe connections and built-in actions (D-350).
--
-- stripe_connections: a Stripe account a workspace connected with a restricted key, sealed by the
-- vault for stripe-key:<id> (only its last four characters in clear). Weir created its own webhook
-- endpoint in the account (endpoint_id); its signing secret is sealed for stripe-webhook:<id>.
-- stripe_actions: the built-in actions an admin turned on, each with its connector contract, like
-- hubspot_actions (0056, D-243); contracts are deprecated, never deleted.
-- stripe_webhook_tenant() finds the tenant of a connection named in a webhook URL before the
-- tenant is known (IDs only), as hubspot_webhook_tenant() does (0055).
--
-- Rollback (expand-only), as weir_owner:
--   drop function stripe_webhook_tenant(text);
--   drop table stripe_actions; drop table stripe_connections;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
--   (delete the webhook endpoints named "Weir" in each connected Stripe account by hand.)

CREATE TABLE "stripe_actions" (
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
	CONSTRAINT "stripe_actions_pkey" PRIMARY KEY("connection_id","action"),
	CONSTRAINT "stripe_actions_connection_id_check" CHECK ("connection_id" ~ '^stc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_actions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_actions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_actions_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_actions_action_check" CHECK ("action" in ('find_customer', 'get_payment', 'create_payment_link', 'create_invoice', 'refund_payment')),
	CONSTRAINT "stripe_actions_risk_override_check" CHECK ("stripe_actions"."risk_override" is null or "stripe_actions"."risk_override" in ('low', 'medium', 'high')),
	CONSTRAINT "stripe_actions_enabled_check" CHECK (not "stripe_actions"."enabled" or "stripe_actions"."contract_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "stripe_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"account_id" text,
	"key_enc" text NOT NULL,
	"key_hint" text NOT NULL,
	"events" text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"endpoint_id" text NOT NULL,
	"webhook_secret_enc" text NOT NULL,
	"action_prefix" text,
	"last_event_at" timestamp with time zone,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_connections_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "stripe_connections_id_check" CHECK ("id" ~ '^stc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_connections_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_connections_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_connections_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "stripe_connections_name_check" CHECK (length("stripe_connections"."name") between 3 and 100),
	CONSTRAINT "stripe_connections_mode_check" CHECK ("stripe_connections"."mode" in ('test', 'live')),
	CONSTRAINT "stripe_connections_account_id_check" CHECK ("account_id" is null or "account_id" ~ '^acct_[A-Za-z0-9]{1,250}$'),
	CONSTRAINT "stripe_connections_key_enc_check" CHECK ("key_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("key_enc") <= 8192),
	CONSTRAINT "stripe_connections_key_hint_check" CHECK ("key_hint" ~ '^[A-Za-z0-9]{4}$'),
	CONSTRAINT "stripe_connections_events_check" CHECK (cardinality("events") between 1 and 7 and "events" <@ array['stripe.checkout.completed', 'stripe.payment.succeeded', 'stripe.payment.failed', 'stripe.invoice.paid', 'stripe.invoice.overdue', 'stripe.refund.created', 'stripe.dispute.opened']::text[]),
	CONSTRAINT "stripe_connections_status_check" CHECK ("stripe_connections"."status" in ('active', 'paused', 'failed')),
	CONSTRAINT "stripe_connections_endpoint_id_check" CHECK ("endpoint_id" ~ '^we_[A-Za-z0-9]{1,250}$'),
	CONSTRAINT "stripe_connections_webhook_secret_check" CHECK ("webhook_secret_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("webhook_secret_enc") <= 8192),
	CONSTRAINT "stripe_connections_action_prefix_check" CHECK ("action_prefix" is null or "action_prefix" ~ '^[a-z][a-z0-9_]{1,30}$'),
	CONSTRAINT "stripe_connections_last_error_check" CHECK (coalesce(length("stripe_connections"."last_error"), 0) <= 300)
);
--> statement-breakpoint
ALTER TABLE "stripe_actions" ADD CONSTRAINT "stripe_actions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_actions" ADD CONSTRAINT "stripe_actions_connection_fk" FOREIGN KEY ("connection_id","workspace_id") REFERENCES "public"."stripe_connections"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_actions" ADD CONSTRAINT "stripe_actions_contract_fk" FOREIGN KEY ("contract_id","workspace_id") REFERENCES "public"."contracts"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_actions" ADD CONSTRAINT "stripe_actions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_connections" ADD CONSTRAINT "stripe_connections_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_connections" ADD CONSTRAINT "stripe_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_connections" ADD CONSTRAINT "stripe_connections_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_actions_contract_unique" ON "stripe_actions" USING btree ("contract_id");--> statement-breakpoint
CREATE INDEX "stripe_actions_org_id_idx" ON "stripe_actions" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_connections_workspace_account_unique" ON "stripe_connections" USING btree ("workspace_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_connections_workspace_action_prefix_unique" ON "stripe_connections" USING btree ("workspace_id","action_prefix");--> statement-breakpoint
CREATE INDEX "stripe_connections_org_id_idx" ON "stripe_connections" USING btree ("org_id");--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER stripe_connections_set_updated_at BEFORE UPDATE ON stripe_connections
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER stripe_actions_set_updated_at BEFORE UPDATE ON stripe_actions
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE stripe_connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE stripe_connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY stripe_connections_tenant ON stripe_connections
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY stripe_connections_webhook_tenant ON stripe_connections FOR SELECT TO weir_owner
  USING (current_setting('app.stripe_webhook', true) = 'on');--> statement-breakpoint
ALTER TABLE stripe_actions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE stripe_actions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY stripe_actions_tenant ON stripe_actions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- The tenant of a connection, for the api's POST /v1/hooks/stripe/{id} before the signature is
-- checked; IDs only (the secret is then read in withTenant()).
CREATE FUNCTION stripe_webhook_tenant(p_connection_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_connection_id IS NULL OR p_connection_id !~ '^stc_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.stripe_webhook', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id FROM stripe_connections c
    WHERE c.id = p_connection_id;
  PERFORM set_config('app.stripe_webhook', '', true);
END;
$$;--> statement-breakpoint

COMMENT ON COLUMN stripe_connections.key_enc IS
  'D-350: the restricted key sealed by the vault for stripe-key:<id>; never selected for display.';--> statement-breakpoint
COMMENT ON COLUMN stripe_connections.webhook_secret_enc IS
  'D-350: the webhook endpoint signing secret sealed by the vault for stripe-webhook:<id>; never selected for display.';--> statement-breakpoint
COMMENT ON TABLE stripe_actions IS
  'D-350: built-in actions of a Stripe connection; each one turned on has a connector contract. No values are stored.';--> statement-breakpoint

-- Grants. A connection's tenant, mode and creator are fixed (another account is another
-- connection); its name, key, events, status, endpoint, account, prefix and last event change
-- through Developers > Integrations and the webhook endpoint. An action's identity (connection,
-- action, tenant) is fixed; whether it is on, its contract, tier and approval switch change.
REVOKE ALL ON stripe_connections FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON stripe_connections TO weir_app;--> statement-breakpoint
GRANT UPDATE (name, account_id, key_enc, key_hint, events, status, endpoint_id, webhook_secret_enc,
  action_prefix, last_event_at, last_error)
  ON stripe_connections TO weir_app;--> statement-breakpoint
REVOKE ALL ON stripe_actions FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON stripe_actions TO weir_app;--> statement-breakpoint
GRANT UPDATE (enabled, contract_id, risk_override, require_approval)
  ON stripe_actions TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION stripe_webhook_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION stripe_webhook_tenant(text) TO weir_app;
