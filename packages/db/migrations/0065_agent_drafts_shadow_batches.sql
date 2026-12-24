-- Draft agent versions (D-322) and Shadow batches (D-323).
--
-- agent_drafts: at most one unpublished configuration per model-driven agent (the Configuration
-- tab's settings as an agent snapshot). Live turns and flow steps never read it; only the
-- Playground (when the draft is chosen) and Shadow mode do. Publishing applies it as a new
-- agent version and deletes the row; discarding deletes it. Configuration, not guest data; the
-- ledger entries (agent.draft_saved, agent.draft_published, agent.draft_discarded) carry versions
-- and changed setting names only.
--
-- shadow_batches: many handled HubSpot tickets replayed against one agent version, each as a
-- shadow run. Holds ticket references, run IDs and the batch title; thread text stays on
-- shadow_runs. Deleted with its runs by the retention sweep after the transcript days.
--
-- shadow_runs gains draft_snapshot (the draft a run replayed, frozen when queued) and batch_id.
--
-- Rollback (expand-only), as weir_owner:
--   alter table shadow_runs drop column batch_id, drop column draft_snapshot;
--   drop table shadow_batches;
--   drop table agent_drafts;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Ledger entries of the new types remain and read as agent entries.

CREATE TABLE "agent_drafts" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"base_version" integer,
	"snapshot" jsonb NOT NULL,
	"created_by" text,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_drafts_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_drafts_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_drafts_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_drafts_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_drafts_updated_by_check" CHECK ("updated_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_drafts_base_version_check" CHECK ("agent_drafts"."base_version" is null or "agent_drafts"."base_version" >= 1),
	CONSTRAINT "agent_drafts_snapshot_check" CHECK (jsonb_typeof("agent_drafts"."snapshot") = 'object' and "agent_drafts"."snapshot"->>'kind' = 'llm' and length("agent_drafts"."snapshot"::text) <= 200000)
);
--> statement-breakpoint
CREATE TABLE "shadow_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"agent_version" integer,
	"draft_snapshot" jsonb,
	"source" text NOT NULL,
	"source_batch_id" text,
	"connection_id" text,
	"inbox_id" text,
	"closed_from" timestamp with time zone,
	"closed_to" timestamp with time zone,
	"title" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"items" jsonb NOT NULL,
	"total" integer NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"requested_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "shadow_batches_id_check" CHECK ("id" ~ '^shb_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_source_batch_id_check" CHECK ("source_batch_id" ~ '^shb_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_connection_id_check" CHECK ("connection_id" ~ '^hsc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_requested_by_check" CHECK ("requested_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "shadow_batches_source_check" CHECK ("source" in ('inbox', 'tickets', 'batch')),
	CONSTRAINT "shadow_batches_status_check" CHECK ("status" in ('queued', 'importing', 'started', 'failed')),
	CONSTRAINT "shadow_batches_agent_version_check" CHECK ("shadow_batches"."agent_version" is null or "shadow_batches"."agent_version" >= 1),
	CONSTRAINT "shadow_batches_inbox_check" CHECK ("shadow_batches"."inbox_id" is null or "shadow_batches"."inbox_id" ~ '^[0-9]{1,30}$'),
	CONSTRAINT "shadow_batches_title_check" CHECK (length("shadow_batches"."title") between 1 and 300),
	CONSTRAINT "shadow_batches_reason_check" CHECK (coalesce(length("shadow_batches"."reason"), 0) <= 1000),
	CONSTRAINT "shadow_batches_items_check" CHECK (jsonb_typeof("shadow_batches"."items") = 'array' and jsonb_array_length("shadow_batches"."items") = "shadow_batches"."total" and length("shadow_batches"."items"::text) <= 100000),
	CONSTRAINT "shadow_batches_total_check" CHECK ("shadow_batches"."total" between 1 and 30 and "shadow_batches"."attempts" >= 0),
	CONSTRAINT "shadow_batches_draft_check" CHECK ("shadow_batches"."draft_snapshot" is null or (jsonb_typeof("shadow_batches"."draft_snapshot") = 'object' and length("shadow_batches"."draft_snapshot"::text) <= 200000))
);
--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD COLUMN "draft_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD COLUMN "batch_id" text;--> statement-breakpoint
ALTER TABLE "agent_drafts" ADD CONSTRAINT "agent_drafts_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_drafts" ADD CONSTRAINT "agent_drafts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_drafts" ADD CONSTRAINT "agent_drafts_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_drafts" ADD CONSTRAINT "agent_drafts_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_drafts" ADD CONSTRAINT "agent_drafts_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_batches" ADD CONSTRAINT "shadow_batches_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_batches" ADD CONSTRAINT "shadow_batches_requested_by_users_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_batches" ADD CONSTRAINT "shadow_batches_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shadow_batches" ADD CONSTRAINT "shadow_batches_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_drafts_workspace_idx" ON "agent_drafts" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "agent_drafts_org_id_idx" ON "agent_drafts" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "shadow_batches_agent_idx" ON "shadow_batches" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "shadow_batches_workspace_created_idx" ON "shadow_batches" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "shadow_batches_org_id_idx" ON "shadow_batches" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_batch_id_shadow_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."shadow_batches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shadow_runs_batch_idx" ON "shadow_runs" USING btree ("batch_id");--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_batch_id_check" CHECK ("batch_id" ~ '^shb_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "shadow_runs" ADD CONSTRAINT "shadow_runs_draft_check" CHECK ("shadow_runs"."draft_snapshot" is null or (jsonb_typeof("shadow_runs"."draft_snapshot") = 'object' and length("shadow_runs"."draft_snapshot"::text) <= 200000));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER agent_drafts_set_updated_at BEFORE UPDATE ON agent_drafts
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER shadow_batches_set_updated_at BEFORE UPDATE ON shadow_batches
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE agent_drafts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_drafts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_drafts_tenant ON agent_drafts
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
ALTER TABLE shadow_batches ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE shadow_batches FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shadow_batches_tenant ON shadow_batches
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A draft's agent and owner are fixed; a save rewrites its snapshot and author; publish
-- and discard delete it. A batch's identity, version and source are fixed; the engine moves its
-- status and items; the retention sweep deletes it.
REVOKE ALL ON agent_drafts FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_drafts TO weir_app;--> statement-breakpoint
GRANT UPDATE (snapshot, updated_by) ON agent_drafts TO weir_app;--> statement-breakpoint
REVOKE ALL ON shadow_batches FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON shadow_batches TO weir_app;--> statement-breakpoint
GRANT UPDATE (status, reason, items, attempts) ON shadow_batches TO weir_app;--> statement-breakpoint

COMMENT ON TABLE agent_drafts IS 'D-322: one unpublished configuration per agent; never read by live turns.';--> statement-breakpoint
COMMENT ON TABLE shadow_batches IS 'D-323: many handled HubSpot tickets replayed against one agent version; deleted after the workspace transcript days.';--> statement-breakpoint
COMMENT ON COLUMN shadow_runs.draft_snapshot IS 'D-322: the agent draft the run replayed, frozen when queued.';
