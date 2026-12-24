-- HubSpot OAuth install and CRM write actions (D-242, D-243).
--
-- hubspot_connections may now sign in with "Connect with HubSpot" (OAuth): token_enc then holds
-- the current access token and refresh_token_enc the refresh token, both sealed by the vault, with
-- token_expires_at saying when to renew it and scopes what HubSpot granted. Private app token
-- connections are unchanged (auth_kind 'private_app'). action_prefix names a connection's CRM
-- action contracts (<prefix>.<action>), set when the first action is turned on.
-- hubspot_actions: the built-in CRM actions an admin turned on, each with its connector contract,
-- like mcp_tools (0033, D-167); contracts are deprecated, never deleted.
--
-- Rollback (expand-only), as weir_owner:
--   drop table hubspot_actions;
--   alter table hubspot_connections drop constraint hubspot_connections_action_prefix_check,
--   drop constraint hubspot_connections_scopes_check, drop constraint hubspot_connections_auth_check,
--   drop constraint hubspot_connections_id_workspace_id_unique;
--   drop index hubspot_connections_workspace_action_prefix_unique;
--   alter table hubspot_connections drop column action_prefix, drop column scopes,
--   drop column token_expires_at, drop column refresh_token_enc, drop column auth_kind
--   (only after deleting OAuth connections, whose token_enc is a short-lived access token);
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "hubspot_actions" (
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
	CONSTRAINT "hubspot_actions_pkey" PRIMARY KEY("connection_id","action"),
	CONSTRAINT "hubspot_actions_connection_id_check" CHECK ("connection_id" ~ '^hsc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_actions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_actions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_actions_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_actions_action_check" CHECK ("action" in ('create_contact', 'update_contact', 'create_ticket', 'update_ticket', 'add_note', 'associate')),
	CONSTRAINT "hubspot_actions_risk_override_check" CHECK ("hubspot_actions"."risk_override" is null or "hubspot_actions"."risk_override" in ('low', 'medium', 'high')),
	CONSTRAINT "hubspot_actions_enabled_check" CHECK (not "hubspot_actions"."enabled" or "hubspot_actions"."contract_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "auth_kind" text DEFAULT 'private_app' NOT NULL;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "refresh_token_enc" text;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "token_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "scopes" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "action_prefix" text;--> statement-breakpoint
-- hubspot_actions reference a connection within its workspace, so this comes first.
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_id_workspace_id_unique" UNIQUE("id","workspace_id");--> statement-breakpoint
ALTER TABLE "hubspot_actions" ADD CONSTRAINT "hubspot_actions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hubspot_actions" ADD CONSTRAINT "hubspot_actions_connection_fk" FOREIGN KEY ("connection_id","workspace_id") REFERENCES "public"."hubspot_connections"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hubspot_actions" ADD CONSTRAINT "hubspot_actions_contract_fk" FOREIGN KEY ("contract_id","workspace_id") REFERENCES "public"."contracts"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hubspot_actions" ADD CONSTRAINT "hubspot_actions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hubspot_actions_contract_unique" ON "hubspot_actions" USING btree ("contract_id");--> statement-breakpoint
CREATE INDEX "hubspot_actions_org_id_idx" ON "hubspot_actions" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "hubspot_connections_workspace_action_prefix_unique" ON "hubspot_connections" USING btree ("workspace_id","action_prefix");--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_auth_check" CHECK (("auth_kind" = 'private_app' and "refresh_token_enc" is null and "token_expires_at" is null) or ("auth_kind" = 'oauth' and "refresh_token_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("refresh_token_enc") <= 8192 and "token_expires_at" is not null));--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_scopes_check" CHECK (cardinality("scopes") <= 100 and array_to_string("scopes", ' ') ~ '^[a-z0-9._ -]*$');--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_action_prefix_check" CHECK ("action_prefix" is null or "action_prefix" ~ '^[a-z][a-z0-9_]{1,30}$');--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER hubspot_actions_set_updated_at BEFORE UPDATE ON hubspot_actions
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE hubspot_actions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE hubspot_actions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY hubspot_actions_tenant ON hubspot_actions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

COMMENT ON COLUMN hubspot_connections.token_enc IS
  'The private app token, or the current OAuth access token (D-242), sealed by the vault for hubspot-connection:<id>; never selected for display.';--> statement-breakpoint
COMMENT ON COLUMN hubspot_connections.refresh_token_enc IS
  'D-242: the OAuth refresh token sealed by the vault for hubspot-refresh:<id>; never selected for display. Renewed under an advisory lock on the connection.';--> statement-breakpoint
COMMENT ON COLUMN hubspot_connections.scopes IS
  'D-242: scopes HubSpot granted the OAuth app; empty for private app tokens.';--> statement-breakpoint
COMMENT ON TABLE hubspot_actions IS
  'D-243: CRM write actions of a HubSpot connection; each one turned on has a connector contract. No values are stored.';--> statement-breakpoint

-- Grants. A connection's sign-in (auth kind, sealed tokens, expiry, scopes) changes when it is
-- connected again or renewed; its action prefix is set once. An action's identity (connection,
-- action, tenant) is fixed; whether it is on, its contract, tier and approval switch change.
GRANT UPDATE (auth_kind, refresh_token_enc, token_expires_at, scopes, action_prefix)
  ON hubspot_connections TO weir_app;--> statement-breakpoint
REVOKE ALL ON hubspot_actions FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON hubspot_actions TO weir_app;--> statement-breakpoint
GRANT UPDATE (enabled, contract_id, risk_override, require_approval)
  ON hubspot_actions TO weir_app;
