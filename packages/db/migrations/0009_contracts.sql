CREATE TABLE "agent_contracts" (
	"agent_id" text NOT NULL,
	"contract_id" text NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"granted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_contracts_pkey" PRIMARY KEY("agent_id","contract_id"),
	CONSTRAINT "agent_contracts_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_contracts_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_contracts_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_contracts_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_contracts_granted_by_check" CHECK ("granted_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$')
);
--> statement-breakpoint
CREATE TABLE "contract_versions" (
	"contract_id" text NOT NULL,
	"version" integer NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"title" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"fields" jsonb NOT NULL,
	"json_schema" jsonb NOT NULL,
	"schema_hash" text NOT NULL,
	"note" text NOT NULL,
	"published_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contract_versions_pkey" PRIMARY KEY("contract_id","version"),
	CONSTRAINT "contract_versions_contract_id_check" CHECK ("contract_id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contract_versions_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contract_versions_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contract_versions_published_by_check" CHECK ("published_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contract_versions_version_check" CHECK ("contract_versions"."version" >= 1),
	CONSTRAINT "contract_versions_title_check" CHECK (length("contract_versions"."title") between 1 and 120),
	CONSTRAINT "contract_versions_description_check" CHECK (length("contract_versions"."description") <= 1000),
	CONSTRAINT "contract_versions_fields_check" CHECK (jsonb_typeof("contract_versions"."fields") = 'array' and jsonb_array_length("contract_versions"."fields") between 1 and 50),
	CONSTRAINT "contract_versions_json_schema_check" CHECK (jsonb_typeof("contract_versions"."json_schema") = 'object'),
	CONSTRAINT "contract_versions_schema_hash_check" CHECK ("schema_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "contract_versions_note_check" CHECK (length("contract_versions"."note") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "contracts" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"current_version" integer NOT NULL,
	"risk" text NOT NULL,
	"approval_policy" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contracts_workspace_name_unique" UNIQUE("workspace_id","name"),
	CONSTRAINT "contracts_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "contracts_id_check" CHECK ("id" ~ '^ctr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contracts_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contracts_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contracts_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "contracts_name_check" CHECK (length("name") <= 200 and "name" ~ '^[a-z0-9_]+(\.[a-z0-9_]+)+$'),
	CONSTRAINT "contracts_current_version_check" CHECK ("contracts"."current_version" >= 1),
	CONSTRAINT "contracts_risk_check" CHECK ("contracts"."risk" in ('low', 'medium', 'high')),
	CONSTRAINT "contracts_approval_policy_check" CHECK (length("contracts"."approval_policy") between 1 and 200),
	CONSTRAINT "contracts_status_check" CHECK ("contracts"."status" in ('active', 'deprecated'))
);
--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_contract_fk" FOREIGN KEY ("contract_id","workspace_id") REFERENCES "public"."contracts"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_contracts" ADD CONSTRAINT "agent_contracts_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_versions" ADD CONSTRAINT "contract_versions_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_versions" ADD CONSTRAINT "contract_versions_published_by_users_id_fk" FOREIGN KEY ("published_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_versions" ADD CONSTRAINT "contract_versions_contract_fk" FOREIGN KEY ("contract_id","workspace_id") REFERENCES "public"."contracts"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contract_versions" ADD CONSTRAINT "contract_versions_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contracts" ADD CONSTRAINT "contracts_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_contracts_contract_idx" ON "agent_contracts" USING btree ("contract_id");--> statement-breakpoint
CREATE INDEX "agent_contracts_org_id_idx" ON "agent_contracts" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "contract_versions_org_id_idx" ON "contract_versions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "contracts_org_id_idx" ON "contracts" USING btree ("org_id");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-30..32, FR-22 #3, SEC-01, §10, D-41,
-- D-115). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the tables and the extra
-- column grant), as conduit_owner:
--   revoke update (contract_names) on api_keys from conduit_app;
--   drop table agent_contracts; alter table contracts drop constraint contracts_current_version_fk;
--   drop table contract_versions; drop table contracts;
--   drop function conduit_contract_versions_immutable(); drop function conduit_contracts_guard();
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the tables loses every contract, version and grant (ledger entries remain); events
-- keep their contract_id and contract_version values.
-- ---------------------------------------------------------------------------------------------

-- The live version must exist. Deferred, because a new contract and its version 1 reference
-- each other and are inserted in one transaction.
ALTER TABLE contracts ADD CONSTRAINT contracts_current_version_fk
  FOREIGN KEY (id, current_version) REFERENCES contract_versions (contract_id, version)
  ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint

-- updated_at maintained by the database (as in 0000). contract_versions never changes (below).
CREATE TRIGGER contracts_set_updated_at BEFORE UPDATE ON contracts
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- FR-31: a published version is immutable, for every role including the owner. Pinned callers
-- validate against it and the ledger records its schema hash.
CREATE FUNCTION conduit_contract_versions_immutable() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'contract versions are immutable' USING ERRCODE = 'integrity_constraint_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER contract_versions_immutable BEFORE UPDATE OR DELETE ON contract_versions
  FOR EACH ROW EXECUTE FUNCTION conduit_contract_versions_immutable();--> statement-breakpoint

-- FR-30, FR-31: the name never changes and the live version only moves forward.
CREATE FUNCTION conduit_contracts_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.name IS DISTINCT FROM OLD.name OR NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
     OR NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    RAISE EXCEPTION 'contract name and workspace are immutable'
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.current_version < OLD.current_version THEN
    RAISE EXCEPTION 'contract version cannot go back' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER contracts_guard BEFORE UPDATE ON contracts
  FOR EACH ROW EXECUTE FUNCTION conduit_contracts_guard();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE contracts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE contracts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY contracts_tenant ON contracts
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE contract_versions ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE contract_versions FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY contract_versions_tenant ON contract_versions
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_contracts ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_contracts FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_contracts_tenant ON agent_contracts
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. Contracts are deprecated, never deleted, and keep their name, tenant and creator;
-- versions are insert-only; grants are inserted and deleted.
REVOKE ALL ON contracts, contract_versions, agent_contracts FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON contracts TO conduit_app;--> statement-breakpoint
GRANT UPDATE (current_version, risk, approval_policy, status) ON contracts TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT ON contract_versions TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_contracts TO conduit_app;--> statement-breakpoint

-- D-41, D-115: the contracts service grants and revokes contracts to API keys by editing the
-- key's contract allow-list (null = every active contract).
GRANT UPDATE (contract_names) ON api_keys TO conduit_app;
