CREATE TABLE "events" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"name" text NOT NULL,
	"data" jsonb NOT NULL,
	"source" jsonb NOT NULL,
	"correlation_id" text NOT NULL,
	"causation_id" text,
	"hop" integer NOT NULL,
	"status" text NOT NULL,
	"reason" text,
	"checks" jsonb NOT NULL,
	"contract_id" text,
	"contract_version" integer,
	"idempotency_key" text,
	"test" boolean DEFAULT false NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "events_id_check" CHECK ("id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "events_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "events_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "events_correlation_id_check" CHECK ("correlation_id" ~ '^cor_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "events_causation_id_check" CHECK ("causation_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "events_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "events_name_check" CHECK (length("name") <= 200 and "name" ~ '^[a-z0-9_]+(\.[a-z0-9_]+)+$'),
	CONSTRAINT "events_ts_check" CHECK ("events"."ts" = date_trunc('milliseconds', "events"."ts")),
	CONSTRAINT "events_data_check" CHECK (jsonb_typeof("events"."data") = 'object'),
	CONSTRAINT "events_source_check" CHECK (jsonb_typeof("source") = 'object' and "source"->>'kind' in ('agent', 'flow', 'webhook', 'schedule', 'human', 'api', 'channel', 'mcp') and jsonb_typeof("source"->'label') = 'string'),
	CONSTRAINT "events_hop_check" CHECK ("events"."hop" >= 0),
	CONSTRAINT "events_status_check" CHECK ("events"."status" in ('accepted', 'blocked')),
	CONSTRAINT "events_reason_check" CHECK (("events"."status" = 'blocked') = ("events"."reason" is not null) and length("events"."reason") <= 1000),
	CONSTRAINT "events_checks_check" CHECK (jsonb_typeof("events"."checks") = 'array'),
	CONSTRAINT "events_contract_version_check" CHECK ("events"."contract_version" is null or ("events"."contract_version" >= 1 and "events"."contract_id" is not null)),
	CONSTRAINT "events_idempotency_key_check" CHECK (length("events"."idempotency_key") between 1 and 512),
	CONSTRAINT "events_meta_check" CHECK (jsonb_typeof("events"."meta") = 'object')
);
--> statement-breakpoint
CREATE TABLE "policies" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"loop_detect" boolean DEFAULT true NOT NULL,
	"max_hops" integer DEFAULT 8 NOT NULL,
	"max_agents" integer DEFAULT 4 NOT NULL,
	"run_token_budget" integer DEFAULT 60000 NOT NULL,
	"rate_limit" integer DEFAULT 600 NOT NULL,
	"idem_window_min" integer DEFAULT 60 NOT NULL,
	"approval_tier" text DEFAULT 'high' NOT NULL,
	"redact_pii" boolean DEFAULT true NOT NULL,
	"pii_fields" text[] DEFAULT array['name', 'guestName', 'email', 'phone']::text[] NOT NULL,
	"retention" jsonb DEFAULT '{"ledgerYears":6,"payloadDays":400,"transcriptDays":90}'::jsonb NOT NULL,
	"legal_hold" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "policies_id_check" CHECK ("id" ~ '^pol_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "policies_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "policies_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "policies_max_hops_check" CHECK ("policies"."max_hops" between 2 and 50),
	CONSTRAINT "policies_max_agents_check" CHECK ("policies"."max_agents" between 1 and 20),
	CONSTRAINT "policies_run_token_budget_check" CHECK ("policies"."run_token_budget" between 1000 and 10000000),
	CONSTRAINT "policies_rate_limit_check" CHECK ("policies"."rate_limit" between 1 and 6000),
	CONSTRAINT "policies_idem_window_min_check" CHECK ("policies"."idem_window_min" between 1 and 1440),
	CONSTRAINT "policies_approval_tier_check" CHECK ("policies"."approval_tier" in ('high', 'medium', 'low')),
	CONSTRAINT "policies_retention_check" CHECK (jsonb_typeof("policies"."retention") = 'object')
);
--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "policies" ADD CONSTRAINT "policies_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_org_id_idx" ON "events" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "events_workspace_ts_idx" ON "events" USING btree ("workspace_id","ts" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "events_correlation_idx" ON "events" USING btree ("workspace_id","correlation_id");--> statement-breakpoint
CREATE INDEX "events_name_ts_idx" ON "events" USING btree ("workspace_id","name","ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "events_accepted_ts_idx" ON "events" USING btree ("workspace_id","ts") WHERE "events"."status" = 'accepted';--> statement-breakpoint
CREATE INDEX "events_idempotency_idx" ON "events" USING btree ("workspace_id","idempotency_key","ts" DESC NULLS LAST) WHERE "events"."status" = 'accepted' and "events"."idempotency_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "policies_workspace_id_unique" ON "policies" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "policies_org_id_idx" ON "policies" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, §3.3, SPEC FR-22..24, FR-100, §10, SEC-01,
-- D-05, D-77). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores both tables), as
-- conduit_owner:
--   drop table events; drop table policies;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping events destroys event history: only roll back before real traffic exists.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER events_set_updated_at BEFORE UPDATE ON events
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER policies_set_updated_at BEFORE UPDATE ON policies
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- D-05: every workspace has exactly one policy row. New workspaces get theirs from the service
-- that creates them (in the same transaction); this backfills workspaces created before this
-- migration, with the column defaults (= DEFAULT_POLICY). workspaces forces RLS on its owner, so
-- the owner reads it only with FORCE lifted for the rest of this transaction; nothing outside the
-- migration's transaction ever sees the table without it.
ALTER TABLE workspaces NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
INSERT INTO policies (id, org_id, workspace_id)
SELECT 'pol_' || (
         -- A random TypeID suffix (SPEC §6.1): 128 random bits as 26 Crockford base32 digits.
         -- Correlated on w.id so it is evaluated once per row.
         SELECT string_agg(substr('0123456789abcdefghjkmnpqrstvwxyz',
                                  substring(u.bits FROM i * 5 + 1 FOR 5)::integer + 1, 1),
                           '' ORDER BY i)
           FROM (SELECT B'00' || ('x' || replace(gen_random_uuid()::text, '-', ''))::bit(128) AS bits
                  WHERE w.id IS NOT NULL) u,
                generate_series(0, 25) AS i),
       w.org_id, w.id
  FROM workspaces w;--> statement-breakpoint
ALTER TABLE workspaces FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), both tables workspace-scoped.
ALTER TABLE events ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE events FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY events_tenant ON events
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
ALTER TABLE policies ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE policies FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY policies_tenant ON policies
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. Events are immutable once stored (SPEC §3): the application reads and inserts them,
-- through gateway.publish() only (golden rule 2), and never updates or deletes them. Redaction
-- (FR-95) and retention (FR-96) will get dedicated paths in T6.2 and T6.3.
-- A policy row lives as long as its workspace: no DELETE for the application.
REVOKE ALL ON events FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON policies FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON events TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON policies TO conduit_app;
