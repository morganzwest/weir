CREATE TABLE "route_skips" (
	"event_id" text NOT NULL,
	"flow_id" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"flow_version" integer NOT NULL,
	"reason" text NOT NULL,
	"duplicate_of" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "route_skips_pkey" PRIMARY KEY("event_id","flow_id"),
	CONSTRAINT "route_skips_event_id_check" CHECK ("event_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "route_skips_flow_id_check" CHECK ("flow_id" ~ '^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "route_skips_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "route_skips_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "route_skips_duplicate_of_check" CHECK ("duplicate_of" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "route_skips_reason_check" CHECK ("route_skips"."reason" in ('duplicate')),
	CONSTRAINT "route_skips_flow_version_check" CHECK ("route_skips"."flow_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"flow_id" text NOT NULL,
	"flow_version" integer,
	"draft_revision" integer,
	"snapshot" jsonb NOT NULL,
	"event_id" text NOT NULL,
	"correlation_id" text NOT NULL,
	"hop" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"cursor" text,
	"wait_for" jsonb,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"tokens" bigint DEFAULT 0 NOT NULL,
	"test" boolean DEFAULT false NOT NULL,
	"replay_of" text,
	"resumes" integer DEFAULT 0 NOT NULL,
	"error" text,
	"idempotency_key" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runs_id_check" CHECK ("id" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_flow_id_check" CHECK ("flow_id" ~ '^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_event_id_check" CHECK ("event_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_correlation_id_check" CHECK ("correlation_id" ~ '^cor_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_replay_of_check" CHECK ("replay_of" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "runs_status_check" CHECK ("status" in ('queued', 'running', 'waiting', 'completed', 'failed', 'rejected', 'cancelled')),
	CONSTRAINT "runs_flow_version_check" CHECK ("runs"."flow_version" is not null or "runs"."test"),
	CONSTRAINT "runs_draft_revision_check" CHECK (("runs"."draft_revision" is null) or ("runs"."flow_version" is null and "runs"."draft_revision" >= 1)),
	CONSTRAINT "runs_snapshot_object_check" CHECK (jsonb_typeof("runs"."snapshot") = 'object'),
	CONSTRAINT "runs_hop_check" CHECK ("runs"."hop" >= 0),
	CONSTRAINT "runs_cursor_check" CHECK ("runs"."cursor" is null or length("runs"."cursor") between 1 and 64),
	CONSTRAINT "runs_wait_for_check" CHECK ("runs"."wait_for" is null or jsonb_typeof("runs"."wait_for") = 'object'),
	CONSTRAINT "runs_counters_check" CHECK ("runs"."cost_micro_pence" >= 0 and "runs"."tokens" >= 0 and "runs"."resumes" >= 0),
	CONSTRAINT "runs_error_check" CHECK ("runs"."error" is null or length("runs"."error") <= 2000),
	CONSTRAINT "runs_idempotency_key_check" CHECK ("idempotency_key" is null or "idempotency_key" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "runs_ended_check" CHECK ("runs"."ended_at" is null or ("runs"."started_at" is not null and "runs"."ended_at" >= "runs"."started_at"))
);
--> statement-breakpoint
ALTER TABLE "route_skips" ADD CONSTRAINT "route_skips_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_skips" ADD CONSTRAINT "route_skips_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_skips" ADD CONSTRAINT "route_skips_duplicate_of_runs_id_fk" FOREIGN KEY ("duplicate_of") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_skips" ADD CONSTRAINT "route_skips_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_skips" ADD CONSTRAINT "route_skips_flow_fk" FOREIGN KEY ("flow_id","workspace_id") REFERENCES "public"."flows"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_flow_fk" FOREIGN KEY ("flow_id","workspace_id") REFERENCES "public"."flows"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_flow_version_fk" FOREIGN KEY ("flow_id","flow_version") REFERENCES "public"."flow_versions"("flow_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_replay_of_fk" FOREIGN KEY ("replay_of") REFERENCES "public"."runs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "route_skips_workspace_idx" ON "route_skips" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "route_skips_org_id_idx" ON "route_skips" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "runs_org_id_idx" ON "runs" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "runs_workspace_created_idx" ON "runs" USING btree ("workspace_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runs_flow_created_idx" ON "runs" USING btree ("flow_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "runs_event_idx" ON "runs" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "runs_correlation_idx" ON "runs" USING btree ("workspace_id","correlation_id");--> statement-breakpoint
CREATE INDEX "runs_flow_queued_idx" ON "runs" USING btree ("flow_id","created_at","id") WHERE "runs"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "runs_idempotency_idx" ON "runs" USING btree ("workspace_id","flow_id","idempotency_key","created_at") WHERE "runs"."idempotency_key" is not null;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-23, FR-70, FR-74, FR-76, SEC-01, §10,
-- D-15, D-16, D-99, D-103). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the tables), as
-- conduit_owner:
--   drop table route_skips; drop table runs;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- and, as conduit_app, delete the pending jobs: delete from pgboss.job where name = 'run.start';
-- Dropping the tables loses every run (ledger entries remain).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER runs_set_updated_at BEFORE UPDATE ON runs
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE runs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY runs_tenant ON runs
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE route_skips ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE route_skips FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY route_skips_tenant ON route_skips
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. Runs are never deleted (FR-69) and never change flow, version, snapshot, trigger event,
-- tenant or test flag once created (FR-70); the engine updates their progress. Skips are
-- insert-only.
REVOKE ALL ON runs, route_skips FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON runs TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, cursor, wait_for, cost_micro_pence, tokens, resumes, error, started_at,
              ended_at)
  ON runs TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT ON route_skips TO conduit_app;
