CREATE TABLE "agent_knowledge" (
	"agent_id" text NOT NULL,
	"source_id" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"granted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_knowledge_pkey" PRIMARY KEY("agent_id","source_id"),
	CONSTRAINT "agent_knowledge_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_knowledge_source_id_check" CHECK ("source_id" ~ '^ks_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_knowledge_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_knowledge_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_knowledge_granted_by_check" CHECK ("granted_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$')
);
--> statement-breakpoint
CREATE TABLE "agent_subscriptions" (
	"agent_id" text NOT NULL,
	"event_name" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_subscriptions_pkey" PRIMARY KEY("agent_id","event_name"),
	CONSTRAINT "agent_subscriptions_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_subscriptions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_subscriptions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_subscriptions_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_subscriptions_event_name_check" CHECK (length("event_name") <= 200 and "event_name" ~ '^[a-z0-9_]+(\.[a-z0-9_]+)+$')
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"purpose" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"system_prompt" text NOT NULL,
	"temperature" numeric(2, 1) NOT NULL,
	"max_tokens" integer NOT NULL,
	"daily_budget_pence" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "agents_id_check" CHECK ("id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agents_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agents_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agents_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agents_deleted_by_check" CHECK ("deleted_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agents_name_check" CHECK (length("agents"."name") between 3 and 80),
	CONSTRAINT "agents_purpose_check" CHECK (length("agents"."purpose") between 1 and 500),
	CONSTRAINT "agents_provider_check" CHECK ("agents"."provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure')),
	CONSTRAINT "agents_model_check" CHECK (length("agents"."model") between 1 and 200),
	CONSTRAINT "agents_system_prompt_check" CHECK (length("agents"."system_prompt") between 1 and 20000),
	CONSTRAINT "agents_temperature_check" CHECK ("agents"."temperature" between 0 and 1),
	CONSTRAINT "agents_max_tokens_check" CHECK ("agents"."max_tokens" between 256 and 32000),
	CONSTRAINT "agents_daily_budget_pence_check" CHECK ("agents"."daily_budget_pence" between 100 and 10000000),
	CONSTRAINT "agents_status_check" CHECK ("agents"."status" in ('active', 'paused')),
	CONSTRAINT "agents_deleted_by_check_set" CHECK ("agents"."deleted_by" is null or "agents"."deleted_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "agent_knowledge" ADD CONSTRAINT "agent_knowledge_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_knowledge" ADD CONSTRAINT "agent_knowledge_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_knowledge" ADD CONSTRAINT "agent_knowledge_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_knowledge" ADD CONSTRAINT "agent_knowledge_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_subscriptions" ADD CONSTRAINT "agent_subscriptions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_subscriptions" ADD CONSTRAINT "agent_subscriptions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_subscriptions" ADD CONSTRAINT "agent_subscriptions_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_subscriptions" ADD CONSTRAINT "agent_subscriptions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_knowledge_source_idx" ON "agent_knowledge" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "agent_knowledge_org_id_idx" ON "agent_knowledge" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "agent_subscriptions_route_idx" ON "agent_subscriptions" USING btree ("workspace_id","event_name");--> statement-breakpoint
CREATE INDEX "agent_subscriptions_org_id_idx" ON "agent_subscriptions" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_workspace_name_unique" ON "agents" USING btree ("workspace_id",lower("name")) WHERE "agents"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "agents_org_id_idx" ON "agents" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "agents_org_provider_idx" ON "agents" USING btree ("org_id","provider") WHERE "agents"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-40, FR-42, FR-121, SEC-01, §10, D-12,
-- D-115, D-117, D-120). Generated DDL above is unedited except `NOT VALID` on
-- agent_contracts_agent_fk (below).
--
-- agent_contracts_agent_fk is added NOT VALID: before this migration the contracts service
-- (T3.1, D-115) accepted any well-formed agent ID, so a database may hold grants to agents that
-- never existed. An owner without BYPASSRLS (D-55) cannot see, let alone delete, them here.
-- Every new or changed grant is checked. Only the agent runtime publishes as an agent (FR-43,
-- T3.8) and it only runs agents that exist, so the old rows grant nothing. Validate later with
--   alter table agent_contracts validate constraint agent_contracts_agent_fk;
-- once a maintenance task has removed orphans.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the tables), as
-- conduit_owner:
--   alter table agent_contracts drop constraint agent_contracts_agent_fk;
--   drop table agent_subscriptions; drop table agent_knowledge; drop table agents;
--   drop function conduit_agents_guard();
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the tables loses every agent, its knowledge and its subscriptions (ledger entries
-- remain; grants in agent_contracts stay, by ID).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000). The join tables are never updated.
CREATE TRIGGER agents_set_updated_at BEFORE UPDATE ON agents
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- D-12: a deleted agent is kept for history and never changes again (no undelete, no edits).
-- An agent never moves to another workspace or organisation, and keeps its creator.
CREATE FUNCTION conduit_agents_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'agent is deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'agent workspace is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER agents_guard BEFORE UPDATE ON agents
  FOR EACH ROW EXECUTE FUNCTION conduit_agents_guard();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE agents ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agents FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agents_tenant ON agents
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_knowledge ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_knowledge FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_knowledge_tenant ON agent_knowledge
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_subscriptions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_subscriptions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_subscriptions_tenant ON agent_subscriptions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. Agents are soft-deleted (D-12), never deleted, and keep their tenant and creator; the
-- join tables are inserted and deleted.
REVOKE ALL ON agents, agent_knowledge, agent_subscriptions FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON agents TO conduit_app;--> statement-breakpoint
GRANT UPDATE (name, purpose, provider, model, system_prompt, temperature, max_tokens,
              daily_budget_pence, status, deleted_at, deleted_by)
  ON agents TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_knowledge TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_subscriptions TO conduit_app;
