-- Setup guide preferences (rebrand step 3, R4, D-210). One row per member and organisation with
-- what the person chose in the guide: welcome answered, guide hidden, steps skipped for now.
-- Progress is derived from real state in packages/core and never stored here.
--
-- Rollback (no other object depends on this table), as weir_owner:
--   drop table setup_guides;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the table only brings the welcome screen and the Overview guide back for everyone.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE "setup_guides" (
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"welcome_seen_at" timestamp with time zone,
	"guide_hidden_at" timestamp with time zone,
	"skipped_steps" text[] DEFAULT '{}'::text[] NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "setup_guides_pkey" PRIMARY KEY("org_id","user_id"),
	CONSTRAINT "setup_guides_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "setup_guides_user_id_check" CHECK ("user_id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "setup_guides_skipped_steps_check" CHECK ("skipped_steps" <@ array['provider', 'knowledge', 'systems', 'contract', 'agent', 'flow', 'try', 'team']::text[])
);
--> statement-breakpoint
ALTER TABLE "setup_guides" ADD CONSTRAINT "setup_guides_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "setup_guides" ADD CONSTRAINT "setup_guides_member_fk" FOREIGN KEY ("org_id","user_id") REFERENCES "public"."members"("org_id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), narrowed to the member as for notifications
-- (D-29): a row is read and written only by its own member (`app.user_id`) inside the tenant.
ALTER TABLE setup_guides ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE setup_guides FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY setup_guides_own_select ON setup_guides FOR SELECT
  USING (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint
CREATE POLICY setup_guides_own_insert ON setup_guides FOR INSERT
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint
CREATE POLICY setup_guides_own_update ON setup_guides FOR UPDATE
  USING (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND user_id = nullif(current_setting('app.user_id', true), ''));--> statement-breakpoint

-- Grants. The keys never change and nothing deletes through the app role (leaving the
-- organisation cascades through setup_guides_member_fk).
REVOKE ALL ON setup_guides FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON setup_guides TO weir_app;--> statement-breakpoint
GRANT UPDATE (welcome_seen_at, guide_hidden_at, skipped_steps, updated_at) ON setup_guides TO weir_app;
