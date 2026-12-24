CREATE TABLE "invoices" (
	"org_id" text NOT NULL,
	"number" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone NOT NULL,
	"amount_pence" bigint NOT NULL,
	"currency" text DEFAULT 'GBP' NOT NULL,
	"status" text DEFAULT 'issued' NOT NULL,
	"file_key" text,
	"issued_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_pkey" PRIMARY KEY("org_id","number"),
	CONSTRAINT "invoices_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "invoices_number_check" CHECK ("invoices"."number" ~ '^[A-Z0-9][A-Z0-9-]{2,39}$'),
	CONSTRAINT "invoices_status_check" CHECK ("invoices"."status" in ('issued', 'paid', 'void')),
	CONSTRAINT "invoices_currency_check" CHECK ("invoices"."currency" in ('GBP')),
	CONSTRAINT "invoices_amount_check" CHECK ("invoices"."amount_pence" >= 0),
	CONSTRAINT "invoices_period_check" CHECK ("invoices"."period_end" >= "invoices"."period_start")
);
--> statement-breakpoint
CREATE TABLE "usage_counters" (
	"org_id" text NOT NULL,
	"period" text NOT NULL,
	"events" bigint DEFAULT 0 NOT NULL,
	"runs" bigint DEFAULT 0 NOT NULL,
	"steps" bigint DEFAULT 0 NOT NULL,
	"tokens" bigint DEFAULT 0 NOT NULL,
	"ledger_bytes" bigint DEFAULT 0 NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_counters_pkey" PRIMARY KEY("org_id","period"),
	CONSTRAINT "usage_counters_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "usage_counters_period_check" CHECK ("usage_counters"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "usage_counters_values_check" CHECK ("usage_counters"."events" >= 0 and "usage_counters"."runs" >= 0 and "usage_counters"."steps" >= 0 and "usage_counters"."tokens" >= 0 and "usage_counters"."ledger_bytes" >= 0)
);
--> statement-breakpoint
ALTER TABLE "workspaces" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_counters" ADD CONSTRAINT "usage_counters_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoices_org_issued_idx" ON "invoices" USING btree ("org_id","issued_at" DESC NULLS LAST);--> statement-breakpoint

-- T7.9 Settings: general, workspaces, billing view, privacy (SPEC FR-04, FR-120, §10, D-42, D-159).
-- 1. workspaces.archived_at: archive and restore from Settings > Workspaces. The service refuses
--    the primary workspace; the gateway refuses events of an archived workspace.
-- 2. usage_counters: one row per organisation and month, rewritten by the nightly usage.rollup
--    job inside withTenant(); the application may insert and update the counters, never delete.
-- 3. invoices: manual records (D-42); the ops script inserts and updates them as conduit_app in
--    withTenant(); never deleted (void instead).
--
-- Rollback (expand-only), as conduit_owner:
--   drop table usage_counters; drop table invoices; alter table workspaces drop column archived_at;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TRIGGER usage_counters_set_updated_at BEFORE UPDATE ON usage_counters
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER invoices_set_updated_at BEFORE UPDATE ON invoices
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), organisation-scoped.
ALTER TABLE usage_counters ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE usage_counters FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY usage_counters_tenant ON usage_counters
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint
ALTER TABLE invoices ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE invoices FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY invoices_tenant ON invoices
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

-- Grants.
REVOKE ALL ON usage_counters FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON usage_counters TO conduit_app;--> statement-breakpoint
GRANT UPDATE (events, runs, steps, tokens, ledger_bytes, computed_at) ON usage_counters TO conduit_app;--> statement-breakpoint
REVOKE ALL ON invoices FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON invoices TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, file_key, amount_pence, period_start, period_end, issued_at) ON invoices TO conduit_app;
