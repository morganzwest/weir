-- Hand-off to people (D-275 to D-278).
--
-- conversation_handoffs: a conversation (or a run without one) handed to the team, who, when and
-- why, the points it used and how each delivery went. While a conversation has an open hand-off
-- the router starts no agent turns for it; "Give back to agent" marks it returned (once).
-- handoff_settings: a workspace's hand-off points. agents.handoff_on_failure: "Hand off when
-- something goes wrong" (on by default). Notifications and Teams channels learn the
-- handoff_requested notice, whose link opens the hand-off. steps.type admits 'handoff' (and
-- keeps 'mcp', 'subflow' and 'foreach' from 0051). conversation_messages admits a
-- hand-off's line to the guest, keyed `handoff:<id>` without a run or turn.
--
-- Rollback (expand-only), as weir_owner:
--   drop table conversation_handoffs, handoff_settings; drop function weir_conversation_handoffs_guard();
--   alter table agents drop column handoff_on_failure;
--   restore the checks of notifications (kind, href), notification_targets (kinds) and steps
--   (type) as 0054 and 0051 left them, and conversation_messages (source) as 0014 created it,
--   after deleting rows that use the new values;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "conversation_handoffs" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"trigger" text NOT NULL,
	"actor" jsonb NOT NULL,
	"reason" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"conversation_id" text,
	"channel" text,
	"correlation_id" text,
	"event_id" text,
	"run_id" text,
	"agent_id" text,
	"points" text[] DEFAULT '{}'::text[] NOT NULL,
	"source_key" text NOT NULL,
	"deliveries" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"returned_by" text,
	"returned_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_handoffs_id_check" CHECK ("id" ~ '^hof_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_returned_by_check" CHECK ("returned_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_correlation_id_check" CHECK ("correlation_id" ~ '^cor_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_event_id_check" CHECK ("event_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_run_id_check" CHECK ("run_id" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_handoffs_status_check" CHECK (("status" = 'open' and "returned_at" is null and "returned_by" is null) or ("status" = 'returned' and "returned_at" is not null)),
	CONSTRAINT "conversation_handoffs_trigger_check" CHECK ("trigger" in ('contract', 'failure', 'flow_step', 'run_failed')),
	CONSTRAINT "conversation_handoffs_actor_check" CHECK (jsonb_typeof("conversation_handoffs"."actor") = 'object' and "conversation_handoffs"."actor" ? 'kind' and "conversation_handoffs"."actor" ? 'label'),
	CONSTRAINT "conversation_handoffs_reason_check" CHECK (length("conversation_handoffs"."reason") between 1 and 500),
	CONSTRAINT "conversation_handoffs_summary_check" CHECK (length("conversation_handoffs"."summary") <= 2000),
	CONSTRAINT "conversation_handoffs_conversation_check" CHECK ("conversation_handoffs"."conversation_id" is null or length("conversation_handoffs"."conversation_id") between 1 and 200),
	CONSTRAINT "conversation_handoffs_channel_check" CHECK (("conversation_handoffs"."conversation_id" is null) = ("conversation_handoffs"."channel" is null) and ("conversation_handoffs"."channel" is null or "conversation_handoffs"."channel" in ('webchat', 'hubspot'))),
	CONSTRAINT "conversation_handoffs_points_check" CHECK ("conversation_handoffs"."points" <@ array['hubspot', 'teams']::text[]),
	CONSTRAINT "conversation_handoffs_source_key_check" CHECK (length("conversation_handoffs"."source_key") between 1 and 300),
	CONSTRAINT "conversation_handoffs_deliveries_check" CHECK (jsonb_typeof("conversation_handoffs"."deliveries") = 'object')
);
--> statement-breakpoint
CREATE TABLE "handoff_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"bell_role" text DEFAULT 'approver' NOT NULL,
	"teams" boolean DEFAULT true NOT NULL,
	"hubspot" boolean DEFAULT true NOT NULL,
	"hubspot_comment" boolean DEFAULT true NOT NULL,
	"hubspot_assignees" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "handoff_settings_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "handoff_settings_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "handoff_settings_updated_by_check" CHECK ("updated_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "handoff_settings_bell_role_check" CHECK ("bell_role" in ('approver', 'builder', 'admin', 'owner')),
	CONSTRAINT "handoff_settings_assignees_check" CHECK (jsonb_typeof("handoff_settings"."hubspot_assignees") = 'array' and jsonb_array_length("handoff_settings"."hubspot_assignees") <= 20)
);
--> statement-breakpoint
ALTER TABLE "conversation_messages" DROP CONSTRAINT "conversation_messages_source_check";--> statement-breakpoint
ALTER TABLE "notification_targets" DROP CONSTRAINT "notification_targets_kinds_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_href_check";--> statement-breakpoint
ALTER TABLE "steps" DROP CONSTRAINT "steps_type_check";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "handoff_on_failure" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_handoffs" ADD CONSTRAINT "conversation_handoffs_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_handoffs" ADD CONSTRAINT "conversation_handoffs_returned_by_users_id_fk" FOREIGN KEY ("returned_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_handoffs" ADD CONSTRAINT "conversation_handoffs_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_settings" ADD CONSTRAINT "handoff_settings_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_settings" ADD CONSTRAINT "handoff_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_settings" ADD CONSTRAINT "handoff_settings_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_handoffs_open_unique" ON "conversation_handoffs" USING btree ("workspace_id","conversation_id") WHERE "conversation_handoffs"."status" = 'open' and "conversation_handoffs"."conversation_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_handoffs_source_unique" ON "conversation_handoffs" USING btree ("workspace_id","source_key");--> statement-breakpoint
CREATE INDEX "conversation_handoffs_list_idx" ON "conversation_handoffs" USING btree ("workspace_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "conversation_handoffs_org_id_idx" ON "conversation_handoffs" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "handoff_settings_org_id_idx" ON "handoff_settings" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_source_check" CHECK (("conversation_messages"."run_id" is null) = ("conversation_messages"."node_id" is null) and not ("conversation_messages"."run_id" is not null and "conversation_messages"."turn_id" is not null) and (("conversation_messages"."run_id" is null and "conversation_messages"."turn_id" is null) = ("conversation_messages"."idempotency_key" is null) or ("conversation_messages"."run_id" is null and "conversation_messages"."turn_id" is null and "conversation_messages"."idempotency_key" like 'handoff:hof%')));--> statement-breakpoint
ALTER TABLE "notification_targets" ADD CONSTRAINT "notification_targets_kinds_check" CHECK (cardinality("kinds") between 1 and 7 and "kinds" <@ array['approval_needed', 'approval_decided', 'approval_sla_breached', 'run_failed', 'event_blocked', 'spend_alert', 'handoff_requested']::text[]);--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("kind" in ('approval_needed', 'run_failed', 'event_blocked', 'approval_sla_breached', 'approval_delegated', 'spend_alert', 'handoff_requested'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_href_check" CHECK ("notifications"."href" ~ '^(approvals\?approval=apr_|runs/run_|events\?event=evt_|settings/billing\?alert=spa_|handoffs\?handoff=hof_)[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_type_check" CHECK ("type" in ('trigger', 'record', 'http', 'message', 'code', 'agent', 'knowledge', 'condition', 'delay', 'wait', 'approval', 'emit', 'mcp', 'subflow', 'foreach', 'handoff'));
--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER conversation_handoffs_set_updated_at BEFORE UPDATE ON conversation_handoffs
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER handoff_settings_set_updated_at BEFORE UPDATE ON handoff_settings
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- A hand-off given back stays given back: a new hand-off is a new row. Below the service too.
CREATE FUNCTION weir_conversation_handoffs_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status = 'returned' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.returned_by IS DISTINCT FROM OLD.returned_by
       OR NEW.returned_at IS DISTINCT FROM OLD.returned_at) THEN
    RAISE EXCEPTION 'hand-off % was already given back', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

CREATE TRIGGER conversation_handoffs_guard BEFORE UPDATE ON conversation_handoffs
  FOR EACH ROW EXECUTE FUNCTION weir_conversation_handoffs_guard();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE conversation_handoffs ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE conversation_handoffs FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY conversation_handoffs_tenant ON conversation_handoffs
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE handoff_settings ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE handoff_settings FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY handoff_settings_tenant ON handoff_settings
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A hand-off's tenant, cause, reason and summary are fixed once raised; only its status
-- (given back, by whom, when) and the engine's delivery record change. Hand-offs are never
-- deleted. Settings change from the console only; their tenant never changes.
REVOKE ALL ON conversation_handoffs FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON conversation_handoffs TO weir_app;--> statement-breakpoint
GRANT UPDATE (status, returned_by, returned_at, deliveries) ON conversation_handoffs TO weir_app;--> statement-breakpoint
REVOKE ALL ON handoff_settings FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON handoff_settings TO weir_app;--> statement-breakpoint
GRANT UPDATE (bell_role, teams, hubspot, hubspot_comment, hubspot_assignees, updated_by)
  ON handoff_settings TO weir_app;--> statement-breakpoint
GRANT UPDATE (handoff_on_failure) ON agents TO weir_app;--> statement-breakpoint

COMMENT ON TABLE conversation_handoffs IS
  'D-276: conversations and runs handed to people; an open row stops agent turns for its conversation.';--> statement-breakpoint
COMMENT ON COLUMN conversation_handoffs.reason IS
  'Tenant data (may name the guest): never copied to the ledger, which keeps its hash (D-95).';--> statement-breakpoint
COMMENT ON TABLE handoff_settings IS 'D-275: a workspace''s hand-off points; no row reads as the defaults.';
