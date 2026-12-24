-- D-261: agent versions. Every saved change to an agent's configuration (model settings and
-- system prompt or a Jev's rules, reply style, budget, knowledge, contract grants, subscriptions)
-- is kept as an immutable `agent_versions` row: a version number per agent, the snapshot of what
-- a turn or step reads (agentSnapshotSchema in @weir/schemas), what made it, an optional change
-- note and its author. Agent turns record the version they ran with (`agent_turns.agent_version`;
-- flow agent steps record it in `steps.agent`, which needs no column). Every agent that is not
-- deleted gets version 1 from its current configuration (change `initial`, no author).
--
-- Expand-only (D-59): the previous release ignores the table and the column. Rollback, as
-- weir_owner:
--   alter table agent_turns drop constraint agent_turns_agent_version_check;
--   alter table agent_turns drop column agent_version;
--   drop table agent_versions;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the table loses the history of every agent (ledger entries remain).

CREATE TABLE "agent_versions" (
	"agent_id" text NOT NULL,
	"version" integer NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"change" text NOT NULL,
	"note" text,
	"restored_from" integer,
	"source_agent_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_versions_pkey" PRIMARY KEY("agent_id","version"),
	CONSTRAINT "agent_versions_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_versions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_versions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_versions_source_agent_id_check" CHECK ("source_agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_versions_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_versions_version_check" CHECK ("agent_versions"."version" >= 1),
	CONSTRAINT "agent_versions_snapshot_check" CHECK (jsonb_typeof("agent_versions"."snapshot") = 'object'),
	CONSTRAINT "agent_versions_change_check" CHECK ("change" in ('initial', 'created', 'configuration', 'access', 'restored', 'duplicated')),
	CONSTRAINT "agent_versions_note_check" CHECK ("agent_versions"."note" is null or length("agent_versions"."note") between 1 and 500),
	CONSTRAINT "agent_versions_restored_from_check" CHECK (("agent_versions"."change" = 'restored') = ("agent_versions"."restored_from" is not null) and ("agent_versions"."restored_from" is null or ("agent_versions"."restored_from" >= 1 and "agent_versions"."restored_from" < "agent_versions"."version"))),
	CONSTRAINT "agent_versions_source_agent_check" CHECK (("agent_versions"."change" = 'duplicated') = ("agent_versions"."source_agent_id" is not null) and ("agent_versions"."source_agent_id" is null or ("agent_versions"."source_agent_id" <> "agent_versions"."agent_id" and "agent_versions"."version" = 1)))
);
--> statement-breakpoint
ALTER TABLE "agent_turns" ADD COLUMN "agent_version" integer;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_source_agent_fk" FOREIGN KEY ("source_agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_versions" ADD CONSTRAINT "agent_versions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_versions_org_id_idx" ON "agent_versions" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_agent_version_check" CHECK ("agent_turns"."agent_version" is null or "agent_turns"."agent_version" >= 1);--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (D-261, SEC-01, BUILD_PLAN §3.1). Generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

COMMENT ON TABLE agent_versions IS 'D-261: immutable versions of an agent''s configuration; the highest is current';--> statement-breakpoint
COMMENT ON COLUMN agent_versions.snapshot IS 'D-261: agentSnapshotSchema (settings or rules, reply style, knowledge, grants, subscriptions)';--> statement-breakpoint
COMMENT ON COLUMN agent_versions.change IS 'D-261: initial, created, configuration, access, restored or duplicated';--> statement-breakpoint
COMMENT ON COLUMN agent_versions.note IS 'D-261: optional change note; may name people, never copied to the ledger (D-95)';--> statement-breakpoint
COMMENT ON COLUMN agent_turns.agent_version IS 'D-261: the agent version the turn ran with; null for turns before versions';--> statement-breakpoint

-- Version 1 for every agent that is not deleted, from its current configuration. The snapshot has
-- the shape the agents service writes (packages/core/src/agents/versions.ts, buildAgentSnapshot);
-- agent-versions.int.test.ts runs this statement and compares. The tables force RLS on their
-- owner, so FORCE is lifted for the rest of this transaction only (as in 0003 and 0025).
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_contracts NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE contracts NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_knowledge NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE knowledge_sources NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_subscriptions NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- backfill:start
INSERT INTO agent_versions (agent_id, version, org_id, workspace_id, snapshot, change)
SELECT a.id, 1, a.org_id, a.workspace_id,
       CASE WHEN a.kind = 'jev'
         THEN jsonb_build_object('kind', 'jev', 'name', a.name, 'purpose', a.purpose,
                                 'rules', a.jev_rules)
         ELSE jsonb_build_object('kind', 'llm', 'name', a.name, 'purpose', a.purpose,
                                 'provider', a.provider, 'model', a.model,
                                 'systemPrompt', a.system_prompt, 'temperature', a.temperature,
                                 'maxTokens', a.max_tokens,
                                 'dailyBudgetPence', a.daily_budget_pence,
                                 'replyStyle', a.reply_style)
       END
       || jsonb_build_object(
            'contracts', coalesce((
              SELECT jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) ORDER BY c.name, c.id)
                FROM agent_contracts ac JOIN contracts c ON c.id = ac.contract_id
               WHERE ac.agent_id = a.id), '[]'::jsonb),
            'knowledge', coalesce((
              SELECT jsonb_agg(jsonb_build_object('id', ks.id, 'name', ks.name) ORDER BY ks.name, ks.id)
                FROM agent_knowledge ak JOIN knowledge_sources ks ON ks.id = ak.source_id
               WHERE ak.agent_id = a.id AND ks.deleted_at IS NULL), '[]'::jsonb),
            'subscribes', coalesce((
              SELECT jsonb_agg(s.event_name ORDER BY s.event_name)
                FROM agent_subscriptions s
               WHERE s.agent_id = a.id), '[]'::jsonb)),
       'initial'
  FROM agents a
 WHERE a.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM agent_versions v WHERE v.agent_id = a.id);--> statement-breakpoint
-- backfill:end
ALTER TABLE agents FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_contracts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE contracts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_knowledge FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE knowledge_sources FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_subscriptions FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE agent_versions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_versions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_versions_tenant ON agent_versions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. Versions are immutable: inserted and read, never updated or deleted. The turn worker
-- records the version a turn ran with once, with its decision.
REVOKE ALL ON agent_versions FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON agent_versions TO weir_app;--> statement-breakpoint
GRANT UPDATE (agent_version) ON agent_turns TO weir_app;
