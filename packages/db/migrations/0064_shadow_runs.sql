-- Shadow mode runs (D-320).
--
-- shadow_runs: a HubSpot ticket conversation that people handled, replayed against an agent in
-- test mode (D-288). The console imports the thread (guest messages and the team's replies) and
-- queues the run; the engine writes one result per guest message (the agent's reply, the judge's
-- verdict and why, the passages it read) and settles the run with its verdict tallies and cost.
-- A person with agents:write may change a result's verdict (results is updated).
--
-- Privacy: thread, results, title, guest_name and handled_by are guest and team data. They stay
-- inside the tenant (RLS) and never reach the ledger (agent.shadow_ran carries IDs, counts and
-- cost only). Runs are deleted by the retention sweep after the workspace's transcript days. The
-- cost counts toward the agent's daily budget (agent-spend.ts).
--
-- Rollback (expand-only), as weir_owner:
--   drop table shadow_runs;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Ledger entries of the new types (agent.shadow_ran, agent.shadow_verdict_changed) remain and read
-- as agent entries.

CREATE TABLE "shadow_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"agent_version" integer,
	"connection_id" text,
	"portal_id" text,
	"ticket_id" text,
	"thread_id" text NOT NULL,
	"source_run_id" text,
	"title" text NOT NULL,
	"guest_name" text,
	"handled_by" text,
	"channel" text DEFAULT 'webchat' NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"thread" jsonb NOT NULL,
	"total" integer NOT NULL,
	"results" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"same" integer DEFAULT 0 NOT NULL,
	"better" integer DEFAULT 0 NOT NULL,
	"worse" integer DEFAULT 0 NOT NULL,
	"handoff" integer DEFAULT 0 NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"requested_by" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shadow_runs_id_check" CHECK ("id" ~ '^shr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_connection_id_check" CHECK ("connection_id" ~ '^hsc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_source_run_id_check" CHECK ("source_run_id" ~ '^shr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_requested_by_check" CHECK ("requested_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_runs_status_check" CHECK ("status" in ('queued', 'running', 'completed', 'failed')),
	CONSTRAINT "shadow_runs_channel_check" CHECK ("channel" in ('webchat', 'email', 'whatsapp', 'sms')),
	CONSTRAINT "shadow_runs_agent_version_check" CHECK ("shadow_runs"."agent_version" is null or "shadow_runs"."agent_version" >= 1),
	CONSTRAINT "shadow_runs_refs_check" CHECK ("shadow_runs"."thread_id" ~ '^[0-9]{1,30}$' and ("shadow_runs"."ticket_id" is null or "shadow_runs"."ticket_id" ~ '^[0-9]{1,30}$') and ("shadow_runs"."portal_id" is null or "shadow_runs"."portal_id" ~ '^[0-9]{1,20}$')),
	CONSTRAINT "shadow_runs_title_check" CHECK (length("shadow_runs"."title") between 1 and 300),
	CONSTRAINT "shadow_runs_names_check" CHECK (coalesce(length("shadow_runs"."guest_name"), 0) <= 120 and coalesce(length("shadow_runs"."handled_by"), 0) <= 120),
	CONSTRAINT "shadow_runs_reason_check" CHECK (coalesce(length("shadow_runs"."reason"), 0) <= 1000),
	CONSTRAINT "shadow_runs_thread_check" CHECK (jsonb_typeof("shadow_runs"."thread") = 'array' and jsonb_array_length("shadow_runs"."thread") <= 120 and length("shadow_runs"."thread"::text) <= 600000),
	CONSTRAINT "shadow_runs_results_check" CHECK (jsonb_typeof("shadow_runs"."results") = 'array' and jsonb_array_length("shadow_runs"."results") <= 20 and length("shadow_runs"."results"::text) <= 4000000),
	CONSTRAINT "shadow_runs_counts_check" CHECK ("shadow_runs"."total" between 1 and 20 and "shadow_runs"."same" >= 0 and "shadow_runs"."better" >= 0 and "shadow_runs"."worse" >= 0 and "shadow_runs"."handoff" >= 0 and "shadow_runs"."same" + "shadow_runs"."better" + "shadow_runs"."worse" + "shadow_runs"."handoff" <= "shadow_runs"."total"),
	CONSTRAINT "shadow_runs_usage_check" CHECK ("shadow_runs"."tokens_in" >= 0 and "shadow_runs"."tokens_out" >= 0 and "shadow_runs"."cost_micro_pence" >= 0 and "shadow_runs"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shadow_runs_agent_idx" ON "shadow_runs" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "shadow_runs_workspace_created_idx" ON "shadow_runs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "shadow_runs_org_id_idx" ON "shadow_runs" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER shadow_runs_set_updated_at BEFORE UPDATE ON shadow_runs
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE shadow_runs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE shadow_runs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shadow_runs_tenant ON shadow_runs
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A run's identity (agent, version, ticket, thread, who) and its imported thread are
-- fixed; the engine moves its status, results, tallies and usage; a verdict change rewrites
-- results and tallies; the retention sweep deletes it.
REVOKE ALL ON shadow_runs FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON shadow_runs TO weir_app;--> statement-breakpoint
GRANT UPDATE (status, reason, results, same, better, worse, handoff, tokens_in, tokens_out,
  cost_micro_pence, attempts, started_at, ended_at) ON shadow_runs TO weir_app;--> statement-breakpoint

COMMENT ON TABLE shadow_runs IS 'D-320: Shadow mode, a handled HubSpot ticket replayed against an agent; guest data, deleted after the workspace transcript days.';--> statement-breakpoint
COMMENT ON COLUMN shadow_runs.thread IS 'D-320: the imported thread (shadowThreadSchema); guest and team messages as text.';--> statement-breakpoint
COMMENT ON COLUMN shadow_runs.results IS 'D-320: one shadowResultSchema per guest message: the agent reply, verdict, why and passages read.';
