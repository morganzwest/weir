CREATE TABLE "flow_triggers" (
	"flow_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"version" integer NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"contract_id" text,
	"cron" text,
	"filter" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "flow_triggers_flow_id_check" CHECK ("flow_id" ~ '^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_triggers_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_triggers_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_triggers_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_triggers_version_check" CHECK ("flow_triggers"."version" >= 1),
	CONSTRAINT "flow_triggers_kind_check" CHECK ("flow_triggers"."kind" in ('contract', 'event', 'webhook', 'schedule')),
	CONSTRAINT "flow_triggers_name_check" CHECK (length("flow_triggers"."name") between 1 and 200),
	CONSTRAINT "flow_triggers_contract_check" CHECK (("flow_triggers"."kind" = 'contract') = ("flow_triggers"."contract_id" is not null)),
	CONSTRAINT "flow_triggers_cron_check" CHECK (("flow_triggers"."kind" = 'schedule') = ("flow_triggers"."cron" is not null)),
	CONSTRAINT "flow_triggers_filter_check" CHECK ("flow_triggers"."filter" is null or length("flow_triggers"."filter") between 1 and 2000)
);
--> statement-breakpoint
CREATE TABLE "flow_versions" (
	"flow_id" text NOT NULL,
	"version" integer NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"definition" jsonb NOT NULL,
	"definition_hash" text NOT NULL,
	"note" text NOT NULL,
	"published_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "flow_versions_pkey" PRIMARY KEY("flow_id","version"),
	CONSTRAINT "flow_versions_flow_id_check" CHECK ("flow_id" ~ '^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_versions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_versions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_versions_published_by_check" CHECK ("published_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flow_versions_version_check" CHECK ("flow_versions"."version" >= 1),
	CONSTRAINT "flow_versions_definition_object_check" CHECK (jsonb_typeof("flow_versions"."definition") = 'object'),
	CONSTRAINT "flow_versions_definition_hash_check" CHECK ("definition_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "flow_versions_note_check" CHECK (length("flow_versions"."note") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "flows" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"current_version" integer,
	"draft" jsonb NOT NULL,
	"draft_revision" integer DEFAULT 1 NOT NULL,
	"draft_hash" text NOT NULL,
	"created_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "flows_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "flows_id_check" CHECK ("id" ~ '^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flows_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flows_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flows_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flows_deleted_by_check" CHECK ("deleted_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "flows_name_check" CHECK (length("flows"."name") between 1 and 100),
	CONSTRAINT "flows_description_check" CHECK (length("flows"."description") <= 500),
	CONSTRAINT "flows_status_check" CHECK ("flows"."status" in ('draft', 'active', 'paused')),
	CONSTRAINT "flows_current_version_check" CHECK (("flows"."status" = 'draft') = ("flows"."current_version" is null) and coalesce("flows"."current_version", 1) >= 1),
	CONSTRAINT "flows_draft_revision_check" CHECK ("flows"."draft_revision" >= 1),
	CONSTRAINT "flows_draft_object_check" CHECK (jsonb_typeof("flows"."draft") = 'object'),
	CONSTRAINT "flows_draft_hash_check" CHECK ("draft_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "flows_deleted_check" CHECK ("flows"."deleted_by" is null or "flows"."deleted_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "flow_triggers" ADD CONSTRAINT "flow_triggers_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_triggers" ADD CONSTRAINT "flow_triggers_flow_fk" FOREIGN KEY ("flow_id","workspace_id") REFERENCES "public"."flows"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_triggers" ADD CONSTRAINT "flow_triggers_version_fk" FOREIGN KEY ("flow_id","version") REFERENCES "public"."flow_versions"("flow_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_triggers" ADD CONSTRAINT "flow_triggers_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_versions" ADD CONSTRAINT "flow_versions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_versions" ADD CONSTRAINT "flow_versions_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_versions" ADD CONSTRAINT "flow_versions_flow_fk" FOREIGN KEY ("flow_id","workspace_id") REFERENCES "public"."flows"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flow_versions" ADD CONSTRAINT "flow_versions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flows" ADD CONSTRAINT "flows_current_version_fk" FOREIGN KEY ("id","current_version") REFERENCES "public"."flow_versions"("flow_id","version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "flow_triggers_workspace_name_idx" ON "flow_triggers" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE INDEX "flow_triggers_workspace_contract_idx" ON "flow_triggers" USING btree ("workspace_id","contract_id") WHERE "flow_triggers"."contract_id" is not null;--> statement-breakpoint
CREATE INDEX "flow_triggers_schedule_idx" ON "flow_triggers" USING btree ("org_id","workspace_id") WHERE "flow_triggers"."kind" = 'schedule';--> statement-breakpoint
CREATE INDEX "flow_versions_workspace_idx" ON "flow_versions" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "flow_versions_org_id_idx" ON "flow_versions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "flows_workspace_idx" ON "flows" USING btree ("workspace_id","updated_at" DESC NULLS LAST) WHERE "flows"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "flows_org_id_idx" ON "flows" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-60, FR-65, FR-66, FR-68, FR-69, SEC-01,
-- §10, D-12, D-101). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the tables), as
-- conduit_owner:
--   drop table flow_triggers; alter table flows drop constraint flows_current_version_fk;
--   drop table flow_versions; drop table flows;
--   drop function conduit_flow_versions_immutable(); drop function conduit_flows_guard();
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the tables loses every flow, draft and published version (ledger entries remain).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000). flow_versions never changes (below).
CREATE TRIGGER flows_set_updated_at BEFORE UPDATE ON flows
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER flow_triggers_set_updated_at BEFORE UPDATE ON flow_triggers
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- FR-66: a published version is immutable, for every role including the owner. Runs pin it and
-- the ledger records its hash, so a changed definition would silently rewrite history.
CREATE FUNCTION conduit_flow_versions_immutable() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'flow versions are immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER flow_versions_immutable BEFORE UPDATE ON flow_versions
  FOR EACH ROW EXECUTE FUNCTION conduit_flow_versions_immutable();--> statement-breakpoint

-- D-12: a deleted flow is kept for history but never changes again (no undelete, no edits), and
-- a published flow never goes back to draft or to an older version.
CREATE FUNCTION conduit_flows_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'flow is deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.current_version IS NOT NULL
     AND (NEW.current_version IS NULL OR NEW.current_version < OLD.current_version) THEN
    RAISE EXCEPTION 'flow version cannot go back' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER flows_guard BEFORE UPDATE ON flows
  FOR EACH ROW EXECUTE FUNCTION conduit_flows_guard();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE flows ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE flows FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY flows_tenant ON flows
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE flow_versions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE flow_versions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY flow_versions_tenant ON flow_versions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE flow_triggers ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE flow_triggers FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY flow_triggers_tenant ON flow_triggers
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. Flows are soft-deleted (D-12), never deleted, and keep their tenant and creator;
-- versions are insert-only; the routing index is maintained by the flow service.
REVOKE ALL ON flows, flow_versions, flow_triggers FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON flows TO conduit_app;--> statement-breakpoint
GRANT UPDATE (name, description, status, current_version, draft, draft_revision, draft_hash,
              deleted_at, deleted_by)
  ON flows TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT ON flow_versions TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON flow_triggers TO conduit_app;
