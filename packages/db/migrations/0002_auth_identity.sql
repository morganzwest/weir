CREATE TABLE "accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_throttles" (
	"key" text PRIMARY KEY NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"window_started_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "invitations" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"inviter_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invitations_id_check" CHECK ("id" ~ '^inv_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "invitations_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "invitations_role_check" CHECK ("invitations"."role" in ('owner', 'admin', 'builder', 'approver', 'viewer')),
	CONSTRAINT "invitations_status_check" CHECK ("invitations"."status" in ('pending', 'accepted', 'rejected', 'canceled'))
);
--> statement-breakpoint
CREATE TABLE "members" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"invited_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "members_id_check" CHECK ("id" ~ '^mem_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "members_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "members_role_check" CHECK ("members"."role" in ('owner', 'admin', 'builder', 'approver', 'viewer')),
	CONSTRAINT "members_status_check" CHECK ("members"."status" in ('active', 'invited', 'suspended'))
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"token" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"active_organization_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_id_check" CHECK ("id" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "users_email_lower_check" CHECK ("users"."email" = lower("users"."email"))
);
--> statement-breakpoint
CREATE TABLE "verifications" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "organisations" ADD COLUMN "primary_workspace_id" text;--> statement-breakpoint
ALTER TABLE "organisations" ADD COLUMN "logo" text;--> statement-breakpoint
ALTER TABLE "organisations" ADD COLUMN "metadata" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_inviter_id_users_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "accounts_user_id_idx" ON "accounts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "accounts_provider_account_idx" ON "accounts" USING btree ("provider_id","account_id");--> statement-breakpoint
CREATE INDEX "auth_throttles_window_idx" ON "auth_throttles" USING btree ("window_started_at");--> statement-breakpoint
CREATE INDEX "invitations_org_id_idx" ON "invitations" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "members_org_id_user_id_unique" ON "members" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "members_user_id_idx" ON "members" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_user_id_idx" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verifications_identifier_idx" ON "verifications" USING btree ("identifier");--> statement-breakpoint
-- Hand-moved: the unique constraint must exist before the foreign key that references it.
ALTER TABLE "workspaces" ADD CONSTRAINT "workspaces_id_org_id_unique" UNIQUE("id","org_id");--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_primary_workspace_fk" FOREIGN KEY ("primary_workspace_id","id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_region_check" CHECK ("organisations"."region" in ('uk'));--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_plan_check" CHECK ("organisations"."plan" in ('trial', 'team', 'business', 'enterprise'));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SEC-01, FR-01, D-01, D-09, D-42, D-AUTHDB).
-- Generated DDL above is unedited except that workspaces_id_org_id_unique moved before the
-- foreign key that needs it.
--
-- Rollback (expand-only migration, D-59: the previous release ignores every new table and column),
-- as conduit_owner:
--   drop policy organisations_member on organisations;
--   drop table invitations, members, verifications, accounts, sessions, auth_throttles, users;
--   alter table organisations drop constraint organisations_primary_workspace_fk,
--     drop constraint organisations_region_check, drop constraint organisations_plan_check,
--     drop column primary_workspace_id, drop column logo, drop column metadata;
--   alter table workspaces drop constraint workspaces_id_org_id_unique;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database for every new table (as in 0000).
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER sessions_set_updated_at BEFORE UPDATE ON sessions
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER accounts_set_updated_at BEFORE UPDATE ON accounts
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER verifications_set_updated_at BEFORE UPDATE ON verifications
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER members_set_updated_at BEFORE UPDATE ON members
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER invitations_set_updated_at BEFORE UPDATE ON invitations
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Identity tables (users, sessions, accounts, verifications, auth_throttles): global, no org_id,
-- no tenant data, so no RLS. Better Auth reaches them through @conduit/db/auth on the conduit_app
-- pool (CONVENTIONS §6 exception, D-AUTHDB).
GRANT SELECT, INSERT, UPDATE, DELETE ON users, sessions, accounts, verifications, auth_throttles
  TO conduit_app;--> statement-breakpoint

-- members: tenant table. Tenant context sees its organisation's rows only. User context (only
-- app.user_id set, see withUser()) sees that user's own memberships in every organisation, so the
-- switcher can list them (FR-03). The second policy never applies inside withTenant(), which
-- always sets app.org_id, so tenant queries cannot see other organisations' rows.
ALTER TABLE members ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE members FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY members_tenant ON members
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint
CREATE POLICY members_self ON members FOR SELECT
  USING (
    coalesce(current_setting('app.org_id', true), '') = ''
    AND user_id = nullif(current_setting('app.user_id', true), '')
  );--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON members TO conduit_app;--> statement-breakpoint

-- organisations: in user context, the organisations the user is an active member of (read only).
CREATE POLICY organisations_member ON organisations FOR SELECT
  USING (
    coalesce(current_setting('app.org_id', true), '') = ''
    AND EXISTS (
      SELECT 1 FROM members m
       WHERE m.org_id = organisations.id
         AND m.user_id = nullif(current_setting('app.user_id', true), '')
         AND m.status = 'active'
    )
  );--> statement-breakpoint

-- invitations: tenant table, organisation in app.org_id only. Invite acceptance (T7.5) adds its
-- own path.
ALTER TABLE invitations ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE invitations FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY invitations_tenant ON invitations
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON invitations TO conduit_app;
