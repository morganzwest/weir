CREATE TABLE "steps" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"status" text NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"first_attempt" integer DEFAULT 1 NOT NULL,
	"input" jsonb,
	"output" jsonb,
	"port" text,
	"error" text,
	"memoised" boolean DEFAULT false NOT NULL,
	"agent" jsonb,
	"logs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lease_until" timestamp with time zone,
	"resume_at" timestamp with time zone,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "steps_run_node_unique" UNIQUE("run_id","node_id"),
	CONSTRAINT "steps_id_check" CHECK ("id" ~ '^stp_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "steps_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "steps_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "steps_run_id_check" CHECK ("run_id" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "steps_status_check" CHECK ("status" in ('running', 'retrying', 'waiting', 'completed', 'failed', 'skipped')),
	CONSTRAINT "steps_type_check" CHECK ("type" in ('trigger', 'record', 'http', 'message', 'code', 'agent', 'knowledge', 'condition', 'delay', 'wait', 'approval', 'emit')),
	CONSTRAINT "steps_port_check" CHECK ("port" is null or "port" in ('out', 'true', 'false', 'approved', 'rejected')),
	CONSTRAINT "steps_node_id_check" CHECK ("steps"."node_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "steps_name_check" CHECK (length("steps"."name") between 1 and 80),
	CONSTRAINT "steps_attempt_check" CHECK ("steps"."first_attempt" >= 1 and "steps"."attempt" >= "steps"."first_attempt" - 1 and "steps"."attempt" >= 1),
	CONSTRAINT "steps_error_check" CHECK ("steps"."error" is null or length("steps"."error") <= 2000),
	CONSTRAINT "steps_logs_check" CHECK (jsonb_typeof("steps"."logs") = 'array' and jsonb_array_length("steps"."logs") <= 500),
	CONSTRAINT "steps_agent_check" CHECK ("steps"."agent" is null or jsonb_typeof("steps"."agent") = 'object'),
	CONSTRAINT "steps_ended_check" CHECK ("steps"."ended_at" is null or "steps"."ended_at" >= "steps"."started_at")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_id_tenant_unique" UNIQUE("id","org_id","workspace_id");--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_run_fk" FOREIGN KEY ("run_id","org_id","workspace_id") REFERENCES "public"."runs"("id","org_id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "steps_org_id_idx" ON "steps" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "steps_workspace_idx" ON "steps" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "steps_run_started_idx" ON "steps" USING btree ("run_id","started_at","id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §6.4, §10 `steps`, FR-71, FR-72, FR-75, FR-77, SEC-01, D-99,
-- D-104). The generated DDL above is unedited except that the `runs_id_tenant_unique` constraint
-- was moved before the steps foreign key that references it.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the new table, column and
-- function), as conduit_owner:
--   drop function run_tenant(text); drop policy runs_tenant_lookup on runs; drop table steps;
--   alter table runs drop constraint runs_id_tenant_unique; alter table runs drop column deadline_at;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- and, as conduit_app, delete the engine jobs:
--   delete from pgboss.job where name in ('run.advance', 'run.timeout');
-- Dropping the table loses every step checkpoint (ledger entries remain).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER steps_set_updated_at BEFORE UPDATE ON steps
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE steps ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE steps FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY steps_tenant ON steps
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- D-104: an engine job carries only `{ runId }` (SPEC §7.3), so the worker must learn the run's
-- tenant before it can open withTenant(). run_tenant() (below, SECURITY DEFINER, owned by
-- conduit_owner) sets app.run_lookup for its own duration only, and this policy lets the owner
-- role, and no other, read the one run with that exact ID. conduit_app can set the same setting
-- but the policy does not apply to it. Only the tenant IDs leave the function.
CREATE POLICY runs_tenant_lookup ON runs FOR SELECT TO conduit_owner
  USING (id = nullif(current_setting('app.run_lookup', true), ''));--> statement-breakpoint

CREATE FUNCTION run_tenant(p_run_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_run_id IS NULL OR p_run_id !~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.run_lookup', p_run_id, true);
  RETURN QUERY
    SELECT r.org_id, r.workspace_id
      FROM runs r
     WHERE r.id = p_run_id;
  PERFORM set_config('app.run_lookup', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Steps are never deleted (runs are retained, FR-69); their identity (run, node, tenant,
-- type, start) is fixed once inserted and the engine updates their progress.
REVOKE ALL ON steps FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON steps TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, attempt, first_attempt, input, output, port, error, memoised, agent, logs,
              lease_until, resume_at, ended_at)
  ON steps TO conduit_app;--> statement-breakpoint
GRANT UPDATE (deadline_at) ON runs TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION run_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION run_tenant(text) TO conduit_app;
