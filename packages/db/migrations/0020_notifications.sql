CREATE TABLE "notifications" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"href" text NOT NULL,
	"subject_id" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"read_at" timestamp with time zone,
	CONSTRAINT "notifications_id_check" CHECK ("id" ~ '^ntf_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notifications_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notifications_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notifications_user_id_check" CHECK ("user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notifications_kind_check" CHECK ("kind" in ('approval_needed', 'run_failed', 'event_blocked', 'approval_sla_breached')),
	CONSTRAINT "notifications_title_check" CHECK (length("notifications"."title") between 1 and 200),
	CONSTRAINT "notifications_body_check" CHECK (length("notifications"."body") <= 500),
	CONSTRAINT "notifications_href_check" CHECK ("notifications"."href" ~ '^(approvals\?approval=apr_|runs/run_|events\?event=evt_)[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notifications_subject_check" CHECK (length("notifications"."subject_id") between 1 and 64),
	CONSTRAINT "notifications_dedupe_key_check" CHECK (length("notifications"."dedupe_key") between 1 and 300)
);
--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notifications_org_id_idx" ON "notifications" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "notifications_bell_idx" ON "notifications" USING btree ("workspace_id","user_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "notifications" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_unread_unique" ON "notifications" USING btree ("workspace_id","user_id","dedupe_key") WHERE "notifications"."read_at" is null;--> statement-breakpoint
CREATE INDEX "notifications_created_at_idx" ON "notifications" USING btree ("created_at");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC FR-24, FR-83, FR-122, §10 `notifications`, SEC-01, D-29,
-- D-133). The generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release never reads or writes the table), as
-- conduit_owner:
--   drop table notifications;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the table loses unread notifications only; everything they point at stays.
-- ---------------------------------------------------------------------------------------------

-- Row level security (BUILD_PLAN §3.1 template), narrowed to the member (D-29): a notification is
-- read and marked read only by its own recipient (`app.user_id`) inside the tenant. Producers run
-- as the engine, an API key, a channel or another member, so INSERT only needs the tenant; the
-- recipient must be a member of the organisation (notifications_member_fk).
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY notifications_insert ON notifications FOR INSERT
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
CREATE POLICY notifications_own_select ON notifications FOR SELECT
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ','))
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint
CREATE POLICY notifications_own_update ON notifications FOR UPDATE
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ','))
         AND user_id = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ','))
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint

-- Grants. Only the read mark ever changes; nothing deletes through the app role (the T6.3
-- retention sweep adds its own path, D-29's 90 days).
REVOKE ALL ON notifications FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON notifications TO conduit_app;--> statement-breakpoint
GRANT UPDATE (read_at) ON notifications TO conduit_app;
