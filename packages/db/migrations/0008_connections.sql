CREATE TABLE "connections" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text DEFAULT 'http' NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"header_names" text[] DEFAULT '{}'::text[] NOT NULL,
	"config_enc" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "connections_id_check" CHECK ("id" ~ '^conn_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "connections_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "connections_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "connections_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "connections_kind_check" CHECK ("connections"."kind" in ('http')),
	CONSTRAINT "connections_name_check" CHECK (length("connections"."name") between 3 and 100),
	CONSTRAINT "connections_base_url_check" CHECK ("base_url" ~ '^https://[^/?#@]+(/[^?#]*)?$' and length("base_url") <= 2000),
	CONSTRAINT "connections_header_names_check" CHECK (cardinality("connections"."header_names") <= 10),
	CONSTRAINT "connections_config_enc_check" CHECK ("config_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("config_enc") <= 65536)
);
--> statement-breakpoint
CREATE TABLE "conversation_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"channel" text NOT NULL,
	"direction" text NOT NULL,
	"body" text NOT NULL,
	"run_id" text,
	"node_id" text,
	"idempotency_key" text,
	"test" boolean DEFAULT false NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_messages_id_check" CHECK ("id" ~ '^msg_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_messages_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_messages_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_messages_run_id_check" CHECK ("run_id" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_messages_conversation_id_check" CHECK (length("conversation_messages"."conversation_id") between 1 and 200),
	CONSTRAINT "conversation_messages_channel_check" CHECK ("conversation_messages"."channel" in ('webchat')),
	CONSTRAINT "conversation_messages_direction_check" CHECK ("conversation_messages"."direction" in ('inbound', 'outbound')),
	CONSTRAINT "conversation_messages_body_check" CHECK (length("conversation_messages"."body") between 1 and 4000),
	CONSTRAINT "conversation_messages_idempotency_key_check" CHECK ("conversation_messages"."idempotency_key" is null or length("conversation_messages"."idempotency_key") <= 300),
	CONSTRAINT "conversation_messages_source_check" CHECK (("conversation_messages"."run_id" is null) = ("conversation_messages"."node_id" is null) and ("conversation_messages"."run_id" is null) = ("conversation_messages"."idempotency_key" is null))
);
--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_run_fk" FOREIGN KEY ("run_id","org_id","workspace_id") REFERENCES "public"."runs"("id","org_id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "connections_workspace_idx" ON "connections" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE INDEX "connections_org_id_idx" ON "connections" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_messages_idempotency_unique" ON "conversation_messages" USING btree ("workspace_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "conversation_messages_conversation_idx" ON "conversation_messages" USING btree ("workspace_id","conversation_id","sent_at");--> statement-breakpoint
CREATE INDEX "conversation_messages_org_id_idx" ON "conversation_messages" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §10 `connections`, §6.3 http and message steps, §7.3, SEC-01,
-- SEC-03, D-17, D-106). The generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores both tables), as
-- conduit_owner:
--   drop table conversation_messages; drop table connections;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping `connections` loses every stored credential (HTTP steps that use one then fail with
-- "The connection used by this step no longer exists."); dropping `conversation_messages` loses
-- the outbound webchat replies. Ledger entries remain.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER connections_set_updated_at BEFORE UPDATE ON connections
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER conversation_messages_set_updated_at BEFORE UPDATE ON conversation_messages
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY connections_tenant ON connections
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE conversation_messages ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE conversation_messages FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY conversation_messages_tenant ON conversation_messages
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A connection's tenant, kind and base URL are fixed at creation (a new base URL is a new
-- connection, so credentials never follow a URL change); its name and sealed headers can be
-- rotated and it can be deleted (T7.6, D-17). Conversation messages are insert-only for now; the
-- retention sweep (T6.3) adds the scrub it needs.
REVOKE ALL ON connections FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON connections TO conduit_app;--> statement-breakpoint
GRANT UPDATE (name, header_names, config_enc) ON connections TO conduit_app;--> statement-breakpoint
REVOKE ALL ON conversation_messages FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON conversation_messages TO conduit_app;
