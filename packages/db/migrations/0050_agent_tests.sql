-- Agent test suites (D-287 to D-290).
--
-- agent_test_suites: an agent's suite settings (run after each change, the judge), one row per
-- agent. agent_test_cases: saved test conversations (a name and a definition the team wrote).
-- agent_test_runs: runs of an agent's tests, by hand or after a change, with counts and cost.
-- agent_test_results: one test in one run, with a copy of the case, what the agent did, each check
-- and the cost, which counts toward the agent's daily budget (agentSpendToday).
--
-- Cases are deleted for real (results keep their copy). Runs and their results are deleted by the
-- retention sweep after the workspace's transcript days. Nothing here reaches the ledger beyond
-- names, counts and IDs.
--
-- Rollback (expand-only), as weir_owner:
--   drop table agent_test_results, agent_test_runs, agent_test_cases, agent_test_suites;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "agent_test_cases" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb NOT NULL,
	"created_by" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_test_cases_id_check" CHECK ("id" ~ '^atc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_cases_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_cases_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_cases_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_cases_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_cases_updated_by_check" CHECK ("updated_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_cases_name_check" CHECK (length("agent_test_cases"."name") between 3 and 120),
	CONSTRAINT "agent_test_cases_definition_check" CHECK (jsonb_typeof("agent_test_cases"."definition") = 'object' and length("agent_test_cases"."definition"::text) <= 65536)
);
--> statement-breakpoint
CREATE TABLE "agent_test_results" (
	"test_run_id" text NOT NULL,
	"case_id" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"position" integer NOT NULL,
	"name" text NOT NULL,
	"definition" jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"action" text,
	"reply" text,
	"call" jsonb,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason" text,
	"latency_ms" integer,
	"provider" text,
	"model" text,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"cost_unknown" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_test_results_pkey" PRIMARY KEY("test_run_id","case_id"),
	CONSTRAINT "agent_test_results_test_run_id_check" CHECK ("test_run_id" ~ '^atr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_results_case_id_check" CHECK ("case_id" ~ '^atc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_results_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_results_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_results_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_results_position_check" CHECK ("agent_test_results"."position" between 0 and 999),
	CONSTRAINT "agent_test_results_name_check" CHECK (length("agent_test_results"."name") between 3 and 120),
	CONSTRAINT "agent_test_results_definition_check" CHECK (jsonb_typeof("agent_test_results"."definition") = 'object' and length("agent_test_results"."definition"::text) <= 65536),
	CONSTRAINT "agent_test_results_status_check" CHECK ("status" in ('pending', 'passed', 'failed', 'errored')),
	CONSTRAINT "agent_test_results_action_check" CHECK ("action" is null or "action" in ('answered', 'called_contract', 'blocked', 'handed_off', 'no_action')),
	CONSTRAINT "agent_test_results_reply_check" CHECK (coalesce(length("agent_test_results"."reply"), 0) <= 4000),
	CONSTRAINT "agent_test_results_call_check" CHECK ("agent_test_results"."call" is null or (jsonb_typeof("agent_test_results"."call") = 'object' and length("agent_test_results"."call"::text) <= 65536)),
	CONSTRAINT "agent_test_results_checks_check" CHECK (jsonb_typeof("agent_test_results"."checks") = 'array' and jsonb_array_length("agent_test_results"."checks") <= 50),
	CONSTRAINT "agent_test_results_reason_check" CHECK (coalesce(length("agent_test_results"."reason"), 0) <= 1000),
	CONSTRAINT "agent_test_results_provider_check" CHECK ("agent_test_results"."provider" is null or "agent_test_results"."provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure')),
	CONSTRAINT "agent_test_results_model_check" CHECK ("agent_test_results"."model" is null or length("agent_test_results"."model") between 1 and 200),
	CONSTRAINT "agent_test_results_usage_check" CHECK ("agent_test_results"."tokens_in" >= 0 and "agent_test_results"."tokens_out" >= 0 and "agent_test_results"."cost_micro_pence" >= 0 and coalesce("agent_test_results"."latency_ms", 0) >= 0)
);
--> statement-breakpoint
CREATE TABLE "agent_test_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"agent_version" integer,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"requested_by" text,
	"reason" text,
	"total" integer NOT NULL,
	"passed" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"errored" integer DEFAULT 0 NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_test_runs_id_workspace_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "agent_test_runs_id_check" CHECK ("id" ~ '^atr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_runs_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_runs_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_runs_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_runs_requested_by_check" CHECK ("requested_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_runs_trigger_check" CHECK ("trigger" in ('manual', 'change')),
	CONSTRAINT "agent_test_runs_status_check" CHECK ("status" in ('queued', 'running', 'completed', 'failed')),
	CONSTRAINT "agent_test_runs_agent_version_check" CHECK ("agent_test_runs"."agent_version" is null or "agent_test_runs"."agent_version" >= 1),
	CONSTRAINT "agent_test_runs_reason_check" CHECK (coalesce(length("agent_test_runs"."reason"), 0) <= 1000),
	CONSTRAINT "agent_test_runs_counts_check" CHECK ("agent_test_runs"."total" between 0 and 1000 and "agent_test_runs"."passed" >= 0 and "agent_test_runs"."failed" >= 0 and "agent_test_runs"."errored" >= 0 and "agent_test_runs"."passed" + "agent_test_runs"."failed" + "agent_test_runs"."errored" <= "agent_test_runs"."total"),
	CONSTRAINT "agent_test_runs_usage_check" CHECK ("agent_test_runs"."tokens_in" >= 0 and "agent_test_runs"."tokens_out" >= 0 and "agent_test_runs"."cost_micro_pence" >= 0 and "agent_test_runs"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "agent_test_suites" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"run_after_change" boolean DEFAULT false NOT NULL,
	"judge" boolean DEFAULT true NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_test_suites_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_suites_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_suites_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_test_suites_updated_by_check" CHECK ("updated_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$')
);
--> statement-breakpoint
ALTER TABLE "agent_test_cases" ADD CONSTRAINT "agent_test_cases_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_cases" ADD CONSTRAINT "agent_test_cases_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_cases" ADD CONSTRAINT "agent_test_cases_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_cases" ADD CONSTRAINT "agent_test_cases_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_cases" ADD CONSTRAINT "agent_test_cases_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_results" ADD CONSTRAINT "agent_test_results_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_results" ADD CONSTRAINT "agent_test_results_run_fk" FOREIGN KEY ("test_run_id","workspace_id") REFERENCES "public"."agent_test_runs"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_results" ADD CONSTRAINT "agent_test_results_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_runs" ADD CONSTRAINT "agent_test_runs_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_runs" ADD CONSTRAINT "agent_test_runs_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_runs" ADD CONSTRAINT "agent_test_runs_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_runs" ADD CONSTRAINT "agent_test_runs_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_suites" ADD CONSTRAINT "agent_test_suites_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_suites" ADD CONSTRAINT "agent_test_suites_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_suites" ADD CONSTRAINT "agent_test_suites_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_test_suites" ADD CONSTRAINT "agent_test_suites_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_test_cases_agent_name_unique" ON "agent_test_cases" USING btree ("agent_id",lower("name"));--> statement-breakpoint
CREATE INDEX "agent_test_cases_agent_idx" ON "agent_test_cases" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_test_cases_org_id_idx" ON "agent_test_cases" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "agent_test_results_case_idx" ON "agent_test_results" USING btree ("workspace_id","case_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_test_results_agent_ended_idx" ON "agent_test_results" USING btree ("workspace_id","agent_id","ended_at") WHERE "agent_test_results"."ended_at" is not null;--> statement-breakpoint
CREATE INDEX "agent_test_results_org_id_idx" ON "agent_test_results" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "agent_test_runs_agent_idx" ON "agent_test_runs" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_test_runs_workspace_created_idx" ON "agent_test_runs" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_test_runs_org_id_idx" ON "agent_test_runs" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "agent_test_suites_org_id_idx" ON "agent_test_suites" USING btree ("org_id");--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER agent_test_suites_set_updated_at BEFORE UPDATE ON agent_test_suites
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER agent_test_cases_set_updated_at BEFORE UPDATE ON agent_test_cases
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER agent_test_runs_set_updated_at BEFORE UPDATE ON agent_test_runs
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER agent_test_results_set_updated_at BEFORE UPDATE ON agent_test_results
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE agent_test_suites ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_test_suites FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_test_suites_tenant ON agent_test_suites
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_test_cases ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_test_cases FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_test_cases_tenant ON agent_test_cases
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_test_runs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_test_runs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_test_runs_tenant ON agent_test_runs
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_test_results ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_test_results FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_test_results_tenant ON agent_test_results
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A suite's agent and tenant are fixed; only its switches change. A case's agent and
-- tenant are fixed; its name and definition change, and it is deleted for real. A run's identity
-- (agent, version, trigger, who, total) is fixed; the engine moves its status and counts; the
-- retention sweep deletes it. A result's identity and copy of the case are fixed; the engine
-- writes the outcome once; results go with their run.
REVOKE ALL ON agent_test_suites FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON agent_test_suites TO weir_app;--> statement-breakpoint
GRANT UPDATE (run_after_change, judge, updated_by) ON agent_test_suites TO weir_app;--> statement-breakpoint
REVOKE ALL ON agent_test_cases FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_test_cases TO weir_app;--> statement-breakpoint
GRANT UPDATE (name, definition, updated_by) ON agent_test_cases TO weir_app;--> statement-breakpoint
REVOKE ALL ON agent_test_runs FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_test_runs TO weir_app;--> statement-breakpoint
GRANT UPDATE (status, reason, passed, failed, errored, tokens_in, tokens_out, cost_micro_pence,
  attempts, started_at, ended_at) ON agent_test_runs TO weir_app;--> statement-breakpoint
REVOKE ALL ON agent_test_results FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_test_results TO weir_app;--> statement-breakpoint
GRANT UPDATE (status, action, reply, call, checks, reason, latency_ms, provider, model, tokens_in,
  tokens_out, cost_micro_pence, cost_unknown, started_at, ended_at)
  ON agent_test_results TO weir_app;--> statement-breakpoint

COMMENT ON TABLE agent_test_cases IS 'D-287: saved agent test conversations; definitions are test data written by the team.';--> statement-breakpoint
COMMENT ON TABLE agent_test_runs IS 'D-290: runs of an agent''s tests; deleted after the workspace transcript days.';--> statement-breakpoint
COMMENT ON TABLE agent_test_results IS 'D-288: one test in one run; cost counts toward the agent''s daily budget.';--> statement-breakpoint
COMMENT ON COLUMN agent_test_runs.agent_version IS 'The agent version tested once agent versions exist; null for the live configuration.';
