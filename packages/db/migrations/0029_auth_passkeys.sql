CREATE TABLE "passkeys" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text,
	"public_key" text NOT NULL,
	"user_id" text NOT NULL,
	"credential_id" text NOT NULL,
	"counter" integer DEFAULT 0 NOT NULL,
	"device_type" text NOT NULL,
	"backed_up" boolean DEFAULT false NOT NULL,
	"transports" text,
	"aaguid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "auth_method" text;--> statement-breakpoint
ALTER TABLE "passkeys" ADD CONSTRAINT "passkeys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "passkeys_user_id_idx" ON "passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "passkeys_credential_id_unique" ON "passkeys" USING btree ("credential_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (FR-10, FR-11, D-36, D-37, BUILD_PLAN T7.2).
--
-- passkeys is an identity table like users, sessions and two_factors: global, no org_id, no tenant
-- data, so no RLS (D-81, D-137). Only Better Auth's passkey plugin reaches it, through
-- @conduit/db/auth on the conduit_app pool, plus the read-only two-factor status that
-- @conduit/core shows admins. Only public keys are stored.
--
-- sessions.auth_method records how a session was created so an organisation that requires
-- two-factor can accept passkey and SSO sessions (D-37). Null for sessions created before.
--
-- Rollback (expand-only, D-59: the previous release ignores the new table and column), as
-- conduit_owner:
--   drop table passkeys;
--   alter table sessions drop column auth_method;
ALTER TABLE sessions ADD CONSTRAINT sessions_auth_method_check
  CHECK (auth_method IS NULL OR auth_method IN ('password', 'passkey', 'sso'));--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON passkeys TO conduit_app;
