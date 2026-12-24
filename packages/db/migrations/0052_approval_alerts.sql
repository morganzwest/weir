-- Approval delegation, out-of-office cover and personal alerts (D-279, D-280, D-281, D-282).
--
-- approvals: who a pending approval was last delegated to, by whom and when (D-279); the guard
-- freezes them once the approval is decided or withdrawn. notifications: the `approval_delegated`
-- kind. member_covers: a member's away dates and their cover (D-280). alert_preferences: the
-- approval alerts a member wants by email and in the browser (D-281). push_subscriptions: one
-- browser (Web Push) subscription per member and device, sealed (D-282).
--
-- Rollback (expand-only), as weir_owner:
--   drop table member_covers, alert_preferences, push_subscriptions;
--   alter table approvals drop constraint approvals_delegation_check,
--     drop constraint approvals_delegated_to_check, drop constraint approvals_delegated_by_check,
--     drop column delegated_to, drop column delegated_by, drop column delegated_at;
--   restore weir_approvals_guard() from 0036; delete from notifications where kind =
--   'approval_delegated' and restore notifications_kind_check from 0020;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "alert_preferences" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"email_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"push_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_preferences_id_check" CHECK ("id" ~ '^alp_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "alert_preferences_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "alert_preferences_user_id_check" CHECK ("user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "alert_preferences_email_kinds_check" CHECK ("email_kinds" <@ array['approval_needed', 'approval_sla_breached', 'approval_delegated']::text[]),
	CONSTRAINT "alert_preferences_push_kinds_check" CHECK ("push_kinds" <@ array['approval_needed', 'approval_sla_breached', 'approval_delegated']::text[])
);
--> statement-breakpoint
CREATE TABLE "member_covers" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"cover_user_id" text NOT NULL,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	"ended_at" timestamp with time zone,
	"ended_by" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_covers_id_check" CHECK ("id" ~ '^cov_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "member_covers_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "member_covers_user_id_check" CHECK ("user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "member_covers_cover_user_id_check" CHECK ("cover_user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "member_covers_ended_by_check" CHECK ("ended_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "member_covers_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "member_covers_self_check" CHECK ("member_covers"."user_id" <> "member_covers"."cover_user_id"),
	CONSTRAINT "member_covers_dates_check" CHECK ("member_covers"."ends_on" >= "member_covers"."starts_on" and "member_covers"."ends_on" - "member_covers"."starts_on" < 365),
	CONSTRAINT "member_covers_ended_check" CHECK ("member_covers"."ended_by" is null or "member_covers"."ended_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"endpoint_hash" text NOT NULL,
	"endpoint_host" text NOT NULL,
	"subscription_enc" text NOT NULL,
	"device_label" text NOT NULL,
	"last_delivered_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_subscriptions_id_check" CHECK ("id" ~ '^psh_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "push_subscriptions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "push_subscriptions_user_id_check" CHECK ("user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "push_subscriptions_endpoint_hash_check" CHECK ("endpoint_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "push_subscriptions_endpoint_host_check" CHECK ("endpoint_host" ~ '^[a-z0-9.-]{3,253}$'),
	CONSTRAINT "push_subscriptions_subscription_enc_check" CHECK ("subscription_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("subscription_enc") <= 16384),
	CONSTRAINT "push_subscriptions_device_label_check" CHECK (length("push_subscriptions"."device_label") between 1 and 100),
	CONSTRAINT "push_subscriptions_last_error_check" CHECK (coalesce(length("push_subscriptions"."last_error"), 0) <= 300)
);
--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "delegated_to" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "delegated_by" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "delegated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "alert_preferences" ADD CONSTRAINT "alert_preferences_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alert_preferences" ADD CONSTRAINT "alert_preferences_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_covers" ADD CONSTRAINT "member_covers_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_covers" ADD CONSTRAINT "member_covers_ended_by_users_id_fk" FOREIGN KEY ("ended_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_covers" ADD CONSTRAINT "member_covers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_covers" ADD CONSTRAINT "member_covers_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_covers" ADD CONSTRAINT "member_covers_cover_fk" FOREIGN KEY ("org_id","cover_user_id") REFERENCES "public"."members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alert_preferences_member_unique" ON "alert_preferences" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "alert_preferences_user_id_idx" ON "alert_preferences" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "member_covers_open_unique" ON "member_covers" USING btree ("org_id","user_id") WHERE "member_covers"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "member_covers_cover_idx" ON "member_covers" USING btree ("org_id","cover_user_id");--> statement-breakpoint
CREATE INDEX "member_covers_user_id_idx" ON "member_covers" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_subscriptions_device_unique" ON "push_subscriptions" USING btree ("org_id","user_id","endpoint_hash");--> statement-breakpoint
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_delegated_to_check" CHECK ("delegated_to" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_delegated_by_check" CHECK ("delegated_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_delegation_check" CHECK (("approvals"."delegated_to" is null and "approvals"."delegated_by" is null and "approvals"."delegated_at" is null)
        or ("approvals"."delegated_to" is not null and "approvals"."delegated_at" is not null));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("kind" in ('approval_needed', 'run_failed', 'event_blocked', 'approval_sla_breached', 'approval_delegated'));--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER member_covers_set_updated_at BEFORE UPDATE ON member_covers
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER alert_preferences_set_updated_at BEFORE UPDATE ON alert_preferences
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER push_subscriptions_set_updated_at BEFORE UPDATE ON push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- D-279: a decided or withdrawn approval's delegation never changes either. Otherwise as 0036.
CREATE OR REPLACE FUNCTION weir_approvals_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status <> 'pending' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR (NEW.comment IS DISTINCT FROM OLD.comment
           AND NOT (NEW.comment = '[redacted]'
                    AND current_user = 'weir_owner'
                    AND current_setting('conduit.privacy_scrub', true) = 'on'))
       OR NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at
       OR NEW.delegated_to IS DISTINCT FROM OLD.delegated_to
       OR NEW.delegated_by IS DISTINCT FROM OLD.delegated_by
       OR NEW.delegated_at IS DISTINCT FROM OLD.delegated_at) THEN
    RAISE EXCEPTION 'approval % was already decided', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sla_breached_at IS NOT NULL AND NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at THEN
    RAISE EXCEPTION 'approval % is already past SLA', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), organisation-scoped like members. Everyone in
-- the organisation may read covers (the notifier, the decision check and the inbox need other
-- members' covers; the services decide what a person is shown). Preferences are read by the
-- notifier for every recipient but written only by their own member. Push subscriptions are read
-- by the notifier and the engine's worker, which also records deliveries and removes expired
-- ones; only their own member adds one.
ALTER TABLE member_covers ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE member_covers FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY member_covers_tenant ON member_covers
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

ALTER TABLE alert_preferences ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE alert_preferences FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY alert_preferences_select ON alert_preferences FOR SELECT
  USING (org_id = current_setting('app.org_id', true));--> statement-breakpoint
CREATE POLICY alert_preferences_own_insert ON alert_preferences FOR INSERT
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint
CREATE POLICY alert_preferences_own_update ON alert_preferences FOR UPDATE
  USING (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint

ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE push_subscriptions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY push_subscriptions_select ON push_subscriptions FOR SELECT
  USING (org_id = current_setting('app.org_id', true));--> statement-breakpoint
CREATE POLICY push_subscriptions_own_insert ON push_subscriptions FOR INSERT
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint
CREATE POLICY push_subscriptions_update ON push_subscriptions FOR UPDATE
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint
CREATE POLICY push_subscriptions_delete ON push_subscriptions FOR DELETE
  USING (org_id = current_setting('app.org_id', true));--> statement-breakpoint

-- Grants. A cover's tenant, member and author are fixed (another person away is another row);
-- its cover, dates and end change. A member's preferences change in place. A subscription's
-- tenant, member and endpoint are fixed (another browser is another row); its keys, name and
-- delivery record change, and it is deleted when turned off or expired. Delegation is one more
-- thing that changes on a pending approval.
REVOKE ALL ON member_covers FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON member_covers TO weir_app;--> statement-breakpoint
GRANT UPDATE (cover_user_id, starts_on, ends_on, ended_at, ended_by) ON member_covers TO weir_app;--> statement-breakpoint
REVOKE ALL ON alert_preferences FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON alert_preferences TO weir_app;--> statement-breakpoint
GRANT UPDATE (email_kinds, push_kinds) ON alert_preferences TO weir_app;--> statement-breakpoint
REVOKE ALL ON push_subscriptions FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON push_subscriptions TO weir_app;--> statement-breakpoint
GRANT UPDATE (subscription_enc, endpoint_host, device_label, last_delivered_at, last_error)
  ON push_subscriptions TO weir_app;--> statement-breakpoint
GRANT UPDATE (delegated_to, delegated_by, delegated_at) ON approvals TO weir_app;
