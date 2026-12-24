CREATE TABLE "mcp_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"url" text NOT NULL,
	"auth_kind" text NOT NULL,
	"config_enc" text NOT NULL,
	"status" text DEFAULT 'untested' NOT NULL,
	"server_name" text,
	"server_version" text,
	"protocol_version" text,
	"last_tested_at" timestamp with time zone,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_connections_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "mcp_connections_id_check" CHECK ("id" ~ '^mcp_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_connections_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_connections_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_connections_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_connections_name_check" CHECK (length("mcp_connections"."name") between 3 and 100),
	CONSTRAINT "mcp_connections_prefix_check" CHECK ("prefix" ~ '^[a-z][a-z0-9_]{1,30}$'),
	CONSTRAINT "mcp_connections_url_check" CHECK ("url" ~ '^https?://[^/?#@]+(/[^#]*)?$' and length("url") <= 2000),
	CONSTRAINT "mcp_connections_auth_kind_check" CHECK ("mcp_connections"."auth_kind" in ('none', 'bearer', 'oauth_client_credentials')),
	CONSTRAINT "mcp_connections_config_enc_check" CHECK ("config_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("config_enc") <= 65536),
	CONSTRAINT "mcp_connections_status_check" CHECK ("mcp_connections"."status" in ('untested', 'connected', 'failed')),
	CONSTRAINT "mcp_connections_server_check" CHECK (coalesce(length("mcp_connections"."server_name"), 0) <= 200 and coalesce(length("mcp_connections"."server_version"), 0) <= 50 and coalesce(length("mcp_connections"."protocol_version"), 0) <= 20),
	CONSTRAINT "mcp_connections_last_error_check" CHECK (coalesce(length("mcp_connections"."last_error"), 0) <= 300)
);
--> statement-breakpoint
CREATE TABLE "mcp_tools" (
	"connection_id" text NOT NULL,
	"name" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"input_schema" jsonb NOT NULL,
	"output_schema" jsonb,
	"annotations" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"available" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"contract_id" text,
	"risk_override" text,
	"require_approval" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_tools_pkey" PRIMARY KEY("connection_id","name"),
	CONSTRAINT "mcp_tools_connection_id_check" CHECK ("connection_id" ~ '^mcp_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_tools_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_tools_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_tools_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "mcp_tools_name_check" CHECK (length("mcp_tools"."name") between 1 and 128),
	CONSTRAINT "mcp_tools_title_check" CHECK (length("mcp_tools"."title") between 1 and 200),
	CONSTRAINT "mcp_tools_description_check" CHECK (length("mcp_tools"."description") <= 2000),
	CONSTRAINT "mcp_tools_schemas_check" CHECK (jsonb_typeof("mcp_tools"."input_schema") = 'object' and ("mcp_tools"."output_schema" is null or jsonb_typeof("mcp_tools"."output_schema") = 'object') and jsonb_typeof("mcp_tools"."annotations") = 'object'),
	CONSTRAINT "mcp_tools_risk_override_check" CHECK ("mcp_tools"."risk_override" is null or "mcp_tools"."risk_override" in ('low', 'medium', 'high')),
	CONSTRAINT "mcp_tools_enabled_check" CHECK (not "mcp_tools"."enabled" or "mcp_tools"."contract_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_connection_fk" FOREIGN KEY ("connection_id","workspace_id") REFERENCES "public"."mcp_connections"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_contract_fk" FOREIGN KEY ("contract_id","workspace_id") REFERENCES "public"."contracts"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_connections_workspace_prefix_unique" ON "mcp_connections" USING btree ("workspace_id","prefix");--> statement-breakpoint
CREATE INDEX "mcp_connections_org_id_idx" ON "mcp_connections" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_tools_contract_unique" ON "mcp_tools" USING btree ("contract_id");--> statement-breakpoint
CREATE INDEX "mcp_tools_org_id_idx" ON "mcp_tools" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (T7.10 outbound MCP connectors, SEC-01, SEC-03; see the MCP
-- connectors D-item in docs/DECISIONS.md). The generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores both tables), as
-- conduit_owner:
--   drop table mcp_tools; drop table mcp_connections;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping them loses the stored MCP credentials and which tools were enabled. The connector
-- contracts stay (contracts are never deleted); MCP steps and agent calls of them then fail with
-- "This connector tool is no longer enabled." Ledger entries remain.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER mcp_connections_set_updated_at BEFORE UPDATE ON mcp_connections
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER mcp_tools_set_updated_at BEFORE UPDATE ON mcp_tools
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE mcp_connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE mcp_connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY mcp_connections_tenant ON mcp_connections
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE mcp_tools ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE mcp_tools FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY mcp_tools_tenant ON mcp_tools
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A connection's tenant, prefix, URL and auth kind are fixed at creation (a new URL is a
-- new connection, so credentials never follow a URL change); its name, sealed credentials and test
-- results change. Tools are rewritten by every test; their tenant and connection are fixed.
REVOKE ALL ON mcp_connections FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON mcp_connections TO conduit_app;--> statement-breakpoint
GRANT UPDATE (name, config_enc, status, server_name, server_version, protocol_version,
  last_tested_at, last_error) ON mcp_connections TO conduit_app;--> statement-breakpoint
REVOKE ALL ON mcp_tools FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON mcp_tools TO conduit_app;--> statement-breakpoint
GRANT UPDATE (title, description, input_schema, output_schema, annotations, available, enabled,
  contract_id, risk_override, require_approval) ON mcp_tools TO conduit_app;
