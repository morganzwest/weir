-- Decision engines (D-307): the engines behind decision agents (today Jev, D-256) that an
-- organisation has set up in Settings > Model providers. A row means "set up": the Agents page shows
-- the Decision agents tab, and decision agents of that engine may be created, duplicated and
-- activated. Turning the engine off deletes the row and pauses its agents in the same transaction
-- (core providers/decision-engines.ts); the ledger keeps the history (`decision_engine.enabled`,
-- `decision_engine.disabled`). Organisation-scoped: RLS on app.org_id, no workspace.
--
-- Backfill: every organisation that already has a Jev that is not deleted gets a 'jev' row, so no
-- existing Jev disappears from the Agents page or is refused activation.
--
-- Rollback (expand-only, D-59: the previous release ignores the table), as weir_owner:
--   drop table decision_engines;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Ledger entries of the two new types remain and read as configuration entries.

CREATE TABLE "decision_engines" (
	"org_id" text NOT NULL,
	"engine" text NOT NULL,
	"enabled_at" timestamp with time zone DEFAULT now() NOT NULL,
	"enabled_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decision_engines_pkey" PRIMARY KEY("org_id","engine"),
	CONSTRAINT "decision_engines_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "decision_engines_enabled_by_check" CHECK ("enabled_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "decision_engines_engine_check" CHECK ("engine" in ('jev'))
);
--> statement-breakpoint
ALTER TABLE "decision_engines" ADD CONSTRAINT "decision_engines_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decision_engines" ADD CONSTRAINT "decision_engines_enabled_by_users_id_fk" FOREIGN KEY ("enabled_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER decision_engines_set_updated_at BEFORE UPDATE ON decision_engines
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Jev is set up for every organisation that already has one (not deleted), so nothing existing
-- disappears. agents forces RLS on its owner, so FORCE is lifted for the rest of this transaction
-- only (as in 0047); decision_engines has no RLS yet. decision-engines-rls.int.test.ts runs this
-- statement and checks it.
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
-- backfill:start
INSERT INTO decision_engines (org_id, engine)
SELECT DISTINCT a.org_id, 'jev'
  FROM agents a
 WHERE a.kind = 'jev'
   AND a.deleted_at IS NULL
ON CONFLICT (org_id, engine) DO NOTHING;--> statement-breakpoint
-- backfill:end
ALTER TABLE agents FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Row level security: organisation-scoped (no workspace column), as provider_credentials (0010).
ALTER TABLE decision_engines ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE decision_engines FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY decision_engines_tenant ON decision_engines
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));--> statement-breakpoint

-- Grants. Set up inserts a row and turning off deletes it; a row never changes, so there is no
-- UPDATE grant (an on/off flag would need one, and a second state to keep consistent).
REVOKE ALL ON decision_engines FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON decision_engines TO weir_app;--> statement-breakpoint

COMMENT ON TABLE decision_engines IS
  'D-307: decision engines (Jev) an organisation has set up; a row means set up, none means off.';
