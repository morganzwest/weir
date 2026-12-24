CREATE TABLE "rate_buckets" (
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"key" text NOT NULL,
	"tokens" double precision NOT NULL,
	"refilled_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rate_buckets_pkey" PRIMARY KEY("workspace_id","key"),
	CONSTRAINT "rate_buckets_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "rate_buckets_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "rate_buckets_key_check" CHECK ("key" ~ '^(workspace|(api_key|agent|webhook):[a-z]+_[0-7][0-9a-hjkmnp-tv-z]{25})$'),
	CONSTRAINT "rate_buckets_tokens_check" CHECK ("rate_buckets"."tokens" >= 0 and "rate_buckets"."tokens" <= 6000)
);
--> statement-breakpoint
ALTER TABLE "policies" ADD COLUMN "source_rate_limit" integer DEFAULT 300 NOT NULL;--> statement-breakpoint
ALTER TABLE "rate_buckets" ADD CONSTRAINT "rate_buckets_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rate_buckets" ADD CONSTRAINT "rate_buckets_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "rate_buckets_org_id_idx" ON "rate_buckets" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_source_rate_limit_check" CHECK ("policies"."source_rate_limit" between 1 and 6000);--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC FR-22 #5, FR-100, SEC-01, D-05, D-131). The generated DDL
-- above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the table and the column),
-- as conduit_owner:
--   drop table rate_buckets; alter table policies drop column source_rate_limit;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping `rate_buckets` only refills every bucket; no event, run or ledger entry is affected.
-- ---------------------------------------------------------------------------------------------

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE rate_buckets ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE rate_buckets FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY rate_buckets_tenant ON rate_buckets
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. The gateway creates a bucket on first use and then only moves its tokens; a bucket lives
-- as long as its workspace (the foreign key cascades), so the application never deletes one.
REVOKE ALL ON rate_buckets FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON rate_buckets TO conduit_app;--> statement-breakpoint
GRANT UPDATE (tokens, refilled_at) ON rate_buckets TO conduit_app;
