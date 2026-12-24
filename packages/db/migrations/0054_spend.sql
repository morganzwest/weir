-- Spend (D-283 spend dashboard and daily spend roll-up, D-284 spend alerts).
--
-- spend_daily: model spend per workspace, calendar day (organisation time zone), agent, source
-- (agent turn or flow agent step), provider and model, rewritten for the most recent days by the
-- nightly usage.rollup_org job; derived data, so weir_app may delete and re-insert it but never
-- update it. spend_alert_rules: amounts a day or a month, or a share of an agent's daily budget,
-- that notify owners and admins once per day or month. notifications and notification_targets
-- admit the new `spend_alert` kind and its link to Settings > Billing and usage.
-- spend_alert_orgs() lists the organisations with an active rule for the engine's
-- spend_alerts.check cron job (IDs only), as hubspot_poll_targets() does (0040).
--
-- Rollback (expand-only), as weir_owner:
--   drop function spend_alert_orgs(); drop table spend_alert_rules, spend_daily;
--   delete from notifications where kind = 'spend_alert';
--   update notification_targets set kinds = array_remove(kinds, 'spend_alert');
--   then restore notifications_kind_check as 0052 left it, and notifications_href_check and
--   notification_targets_kinds_check as 0020 and 0040 created them;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "spend_alert_rules" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text,
	"kind" text NOT NULL,
	"threshold_pence" bigint,
	"percent" integer,
	"status" text DEFAULT 'active' NOT NULL,
	"last_period" text,
	"last_fired_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_alert_rules_id_check" CHECK ("id" ~ '^spa_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_alert_rules_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_alert_rules_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_alert_rules_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_alert_rules_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_alert_rules_kind_check" CHECK ("spend_alert_rules"."kind" in ('daily', 'monthly', 'budget_percent')),
	CONSTRAINT "spend_alert_rules_condition_check" CHECK (("spend_alert_rules"."kind" in ('daily', 'monthly') and "spend_alert_rules"."threshold_pence" is not null and "spend_alert_rules"."threshold_pence" between 1 and 100000000 and "spend_alert_rules"."percent" is null)
        or ("spend_alert_rules"."kind" = 'budget_percent' and "spend_alert_rules"."agent_id" is not null and "spend_alert_rules"."percent" is not null and "spend_alert_rules"."percent" between 1 and 100 and "spend_alert_rules"."threshold_pence" is null)),
	CONSTRAINT "spend_alert_rules_status_check" CHECK ("spend_alert_rules"."status" in ('active', 'paused')),
	CONSTRAINT "spend_alert_rules_last_period_check" CHECK ("last_period" is null or "last_period" ~ '^[0-9]{4}-[0-9]{2}(-[0-9]{2})?$')
);
--> statement-breakpoint
CREATE TABLE "spend_daily" (
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"day" date NOT NULL,
	"agent_id" text NOT NULL,
	"source" text NOT NULL,
	"provider" text DEFAULT '' NOT NULL,
	"model" text DEFAULT '' NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"tokens_in" bigint DEFAULT 0 NOT NULL,
	"tokens_out" bigint DEFAULT 0 NOT NULL,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "spend_daily_pkey" PRIMARY KEY("workspace_id","day","agent_id","source","provider","model"),
	CONSTRAINT "spend_daily_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_daily_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_daily_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "spend_daily_source_check" CHECK ("spend_daily"."source" in ('turn', 'step', 'preview', 'test')),
	CONSTRAINT "spend_daily_provider_check" CHECK (length("spend_daily"."provider") <= 50),
	CONSTRAINT "spend_daily_model_check" CHECK (length("spend_daily"."model") <= 200),
	CONSTRAINT "spend_daily_values_check" CHECK ("spend_daily"."calls" >= 0 and "spend_daily"."tokens_in" >= 0 and "spend_daily"."tokens_out" >= 0 and "spend_daily"."cost_micro_pence" >= 0)
);
--> statement-breakpoint
ALTER TABLE "notification_targets" DROP CONSTRAINT "notification_targets_kinds_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_href_check";--> statement-breakpoint
ALTER TABLE "spend_alert_rules" ADD CONSTRAINT "spend_alert_rules_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_alert_rules" ADD CONSTRAINT "spend_alert_rules_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_alert_rules" ADD CONSTRAINT "spend_alert_rules_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_alert_rules" ADD CONSTRAINT "spend_alert_rules_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_daily" ADD CONSTRAINT "spend_daily_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_daily" ADD CONSTRAINT "spend_daily_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_daily" ADD CONSTRAINT "spend_daily_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "spend_alert_rules_workspace_idx" ON "spend_alert_rules" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "spend_alert_rules_org_id_idx" ON "spend_alert_rules" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "spend_daily_org_day_idx" ON "spend_daily" USING btree ("org_id","day");--> statement-breakpoint
ALTER TABLE "notification_targets" ADD CONSTRAINT "notification_targets_kinds_check" CHECK (cardinality("kinds") between 1 and 6 and "kinds" <@ array['approval_needed', 'approval_decided', 'approval_sla_breached', 'run_failed', 'event_blocked', 'spend_alert']::text[]);--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("kind" in ('approval_needed', 'run_failed', 'event_blocked', 'approval_sla_breached', 'approval_delegated', 'spend_alert'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_href_check" CHECK ("notifications"."href" ~ '^(approvals\?approval=apr_|runs/run_|events\?event=evt_|settings/billing\?alert=spa_)[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER spend_alert_rules_set_updated_at BEFORE UPDATE ON spend_alert_rules
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE spend_daily ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE spend_daily FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY spend_daily_tenant ON spend_daily
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE spend_alert_rules ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE spend_alert_rules FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY spend_alert_rules_tenant ON spend_alert_rules
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY spend_alert_rules_alert_orgs ON spend_alert_rules FOR SELECT TO weir_owner
  USING (current_setting('app.spend_alerts', true) = 'on');--> statement-breakpoint

-- Every organisation with at least one active spend alert rule, for the engine's
-- `spend_alerts.check` cron job; IDs only. Each organisation is then checked in withTenant().
CREATE FUNCTION spend_alert_orgs()
  RETURNS TABLE (org_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.spend_alerts', 'on', true);
  RETURN QUERY SELECT DISTINCT r.org_id FROM spend_alert_rules r
    WHERE r.status = 'active' ORDER BY r.org_id;
  PERFORM set_config('app.spend_alerts', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Spend rows are recomputed, never edited: the roll-up deletes a day's rows and inserts
-- them again. A rule's tenant, workspace, agent and creator are fixed (watching something else is
-- a new rule); its condition, status and last firing change.
REVOKE ALL ON spend_daily FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON spend_daily TO weir_app;--> statement-breakpoint
REVOKE ALL ON spend_alert_rules FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON spend_alert_rules TO weir_app;--> statement-breakpoint
GRANT UPDATE (kind, threshold_pence, percent, status, last_period, last_fired_at)
  ON spend_alert_rules TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION spend_alert_orgs() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION spend_alert_orgs() TO weir_app;
