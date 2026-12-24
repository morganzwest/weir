-- Rebrand: Conduit is now Weir (D-204).
--
-- Database roles are cluster objects that migrations use but do not create. They are renamed
-- conduit_owner -> weir_owner, conduit_app -> weir_app and conduit_monitor -> weir_monitor by
-- infra/postgres/init/00-roles.sql, which runs as the superuser (a role cannot rename itself and
-- weir_owner has no CREATEROLE). ALTER ROLE ... RENAME keeps the role's OID, so ownership,
-- grants, default privileges and every RLS policy (all bound to OIDs) keep working unchanged.
-- On a fresh database the migration runner applies 0000-0035 with the historical role names
-- mapped to the current ones (packages/db/src/migrate.ts), so both paths end in the same state.
--
-- What this migration does, as weir_owner:
-- 1. Renames the trigger functions that carried the old product prefix. Triggers reference
--    functions by OID, so no trigger changes.
-- 2. Redefines the approvals guard, whose body compared current_user with the old owner name as
--    text (0027). Same logic, new name.
-- Custom setting names (conduit.privacy_scrub, conduit.ledger_redact) and the ledger's advisory
-- lock key stay as they are: they live inside merged function bodies and policy expressions, are
-- never shown to anyone, and changing them would mean redefining security-critical functions
-- for no behavioural change (D-204).

ALTER FUNCTION conduit_set_updated_at() RENAME TO weir_set_updated_at;--> statement-breakpoint
ALTER FUNCTION conduit_flow_versions_immutable() RENAME TO weir_flow_versions_immutable;--> statement-breakpoint
ALTER FUNCTION conduit_flows_guard() RENAME TO weir_flows_guard;--> statement-breakpoint
ALTER FUNCTION conduit_contract_versions_immutable() RENAME TO weir_contract_versions_immutable;--> statement-breakpoint
ALTER FUNCTION conduit_contracts_guard() RENAME TO weir_contracts_guard;--> statement-breakpoint
ALTER FUNCTION conduit_org_data_keys_guard() RENAME TO weir_org_data_keys_guard;--> statement-breakpoint
ALTER FUNCTION conduit_agents_guard() RENAME TO weir_agents_guard;--> statement-breakpoint
ALTER FUNCTION conduit_approvals_guard() RENAME TO weir_approvals_guard;--> statement-breakpoint

-- A decided approval's comment may change once more, to [redacted], only inside the owner's
-- definer functions (dsar_scrub(), retention_scrub()): the setting alone is something any session
-- can set, current_user = weir_owner is not (D-156, as in 0027).
CREATE OR REPLACE FUNCTION weir_approvals_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status <> 'pending' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR (NEW.comment IS DISTINCT FROM OLD.comment
           AND NOT (NEW.comment = '[redacted]'
                    AND current_user = 'weir_owner'
                    AND current_setting('conduit.privacy_scrub', true) = 'on'))
       OR NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at) THEN
    RAISE EXCEPTION 'approval % was already decided', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sla_breached_at IS NOT NULL AND NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at THEN
    RAISE EXCEPTION 'approval % is already past SLA', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
