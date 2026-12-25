-- One organisation per install (ADR 0004, FR-01): sign-up closes once any organisation exists.
--
-- weir_app sees only the organisation in app.org_id (SEC-01), so it cannot tell whether another
-- exists. Two SECURITY DEFINER functions answer that with a boolean and nothing else:
--   install_has_organisation()  true when any organisation exists (the sign-up page)
--   install_claim()             the same question under a lock held until the transaction ends, so
--                               of two sign-ups finishing together the second waits for the first
--                               to commit or roll back, and then gets the true answer
-- The answer is read from organisations itself rather than from a flag, so it needs no backfill
-- and cannot drift: installs that already hold several organisations are simply closed.
--
-- Rollback (expand-only: the previous release ignores the policy and functions), as weir_owner:
--   drop function install_claim(); drop function install_has_organisation();
--   drop policy organisations_install_check on organisations;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Rolling back reopens self-serve sign-up in the previous release.

-- install_has_organisation() sets app.install_check for its own duration only; the policy is for
-- the owner role, so the setting gives weir_app nothing.
CREATE POLICY organisations_install_check ON organisations FOR SELECT TO weir_owner
  USING (current_setting('app.install_check', true) = 'on');--> statement-breakpoint

CREATE FUNCTION install_has_organisation()
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_found boolean;
BEGIN
  PERFORM set_config('app.install_check', 'on', true);
  SELECT EXISTS (SELECT 1 FROM organisations) INTO v_found;
  PERFORM set_config('app.install_check', '', true);
  RETURN v_found;
END;
$$;--> statement-breakpoint

-- True when the caller may create the install's organisation. Call it first in the transaction
-- that inserts it. VOLATILE, so the read after the lock sees what the previous holder committed.
CREATE FUNCTION install_claim()
  RETURNS boolean
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('weir:install_claim', 0));
  RETURN NOT install_has_organisation();
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION install_has_organisation() FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION install_claim() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION install_has_organisation() TO weir_app;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION install_claim() TO weir_app;
