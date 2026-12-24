-- Approval details and editable fields (D-314).
--
-- An approval step may carry `details` (longer text for the approver) and editable `fields`
-- (text, long text or number), rendered by the engine when the run parks. The approver may change
-- the values before approving; the approved values are stored in decided_values, set once with the
-- decision. Ledger entries carry the changed keys only, never the values (D-95).
--
-- Privacy: details, field values and decided values may name a guest. The DSAR erase and the
-- retention sweep scrub approvals under the owner role with conduit.privacy_scrub on (0025, 0027);
-- weir_approvals_scrub_form() then also scrubs these columns, so neither function needs changing.
-- RLS on approvals is unchanged.
--
-- Rollback (expand-only), as weir_owner:
--   drop trigger approvals_scrub_form on approvals; drop function weir_approvals_scrub_form();
--   restore weir_approvals_guard() from 0052;
--   revoke update (decided_values) on approvals from weir_app;
--   alter table approvals drop column decided_values, drop column fields, drop column details;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "approvals" ADD COLUMN "details" text;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "fields" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD COLUMN "decided_values" jsonb;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_details_check" CHECK ("approvals"."details" is null or length("approvals"."details") between 1 and 4000);--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_fields_check" CHECK ("approvals"."fields" is null or (jsonb_typeof("approvals"."fields") = 'array' and jsonb_array_length("approvals"."fields") between 1 and 10));--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_decided_values_check" CHECK ("approvals"."decided_values" is null or jsonb_typeof("approvals"."decided_values") = 'object');--> statement-breakpoint

-- FR-82 "first decision wins": decided_values joins the columns a decided approval never changes,
-- except through the privacy scrub (as the comment, 0027).
CREATE OR REPLACE FUNCTION weir_approvals_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_scrub boolean := current_user = 'weir_owner'
                     AND current_setting('conduit.privacy_scrub', true) = 'on';
BEGIN
  IF OLD.status <> 'pending' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR (NEW.comment IS DISTINCT FROM OLD.comment
           AND NOT (NEW.comment = '[redacted]' AND v_scrub))
       OR (NEW.decided_values IS DISTINCT FROM OLD.decided_values AND NOT v_scrub)
       OR NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at
       OR NEW.delegated_to IS DISTINCT FROM OLD.delegated_to
       OR NEW.delegated_by IS DISTINCT FROM OLD.delegated_by
       OR NEW.delegated_at IS DISTINCT FROM OLD.delegated_at) THEN
    RAISE EXCEPTION 'approval % was already decided', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sla_breached_at IS NOT NULL AND NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at THEN
    RAISE EXCEPTION 'approval % is already past SLA', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

-- While the owner scrubs an approval (DSAR erase, retention sweep), its details, field values and
-- decided values are scrubbed too. Field keys, labels and types stay, so the page still renders.
-- Fires after approvals_guard (triggers fire in name order), so the guard sees the scrub's own
-- columns only.
CREATE FUNCTION weir_approvals_scrub_form() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF current_user = 'weir_owner' AND current_setting('conduit.privacy_scrub', true) = 'on' THEN
    NEW.details := CASE WHEN OLD.details IS NULL THEN NULL ELSE '[redacted]' END;
    NEW.fields := CASE WHEN OLD.fields IS NULL THEN NULL ELSE (
      SELECT jsonb_agg(
               CASE WHEN jsonb_typeof(f.value -> 'value') IN ('string', 'number')
                    THEN jsonb_set(f.value, '{value}', to_jsonb('[redacted]'::text))
                    ELSE f.value END
               ORDER BY f.ord)
        FROM jsonb_array_elements(OLD.fields) WITH ORDINALITY AS f(value, ord)) END;
    NEW.decided_values := CASE WHEN OLD.decided_values IS NULL THEN NULL
                               ELSE privacy_scrub_all_jsonb(OLD.decided_values) END;
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

CREATE TRIGGER approvals_scrub_form BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION weir_approvals_scrub_form();--> statement-breakpoint

-- Grants: the decision sets decided_values (packages/core approvals/decide.ts); details and fields
-- are fixed once inserted, like the title.
GRANT UPDATE (decided_values) ON approvals TO weir_app;
