CREATE TABLE "two_factors" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"failed_verification_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "two_factor_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "two_factors" ADD CONSTRAINT "two_factors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "two_factors_user_id_unique" ON "two_factors" USING btree ("user_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (FR-10, D-36, D-137, BUILD_PLAN §3.1).
--
-- two_factors is an identity table like users and sessions: global, no org_id, no tenant data, so
-- no RLS. Only Better Auth reaches it, through @conduit/db/auth on the conduit_app pool
-- (CONVENTIONS §6 exception, D-AUTHDB). The secret and recovery codes are sealed by Better Auth.
--
-- Rollback (expand-only, D-59: the previous release ignores the new table and column), as
-- conduit_owner:
--   drop table two_factors;
--   alter table users drop column two_factor_enabled;
GRANT SELECT, INSERT, UPDATE, DELETE ON two_factors TO conduit_app;
