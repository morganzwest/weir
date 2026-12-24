ALTER TABLE "invitations" ADD COLUMN "token_hash" text;--> statement-breakpoint
ALTER TABLE "invitations" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_token_hash_unique" ON "invitations" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_token_hash_check" CHECK ("invitations"."token_hash" ~ '^[0-9a-f]{64}$');--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §10 `invitations`, FR-14, SEC-01, D-03, D-81, D-163,
-- BUILD_PLAN T7.5). The generated DDL above is unedited.
--
-- An invite link carries a 32-byte random secret; only its SHA-256 is stored (token_hash), and a
-- resend replaces it. The accept page is anonymous until the invitee signs in, so it cannot set
-- app.org_id: invitation_lookup() (SECURITY DEFINER, owned by conduit_owner, as api_key_lookup in
-- 0004, D-86) returns the one invitation with that exact hash, its organisation and nothing
-- else. Everything after that runs under withTenant() for that organisation.
--
-- Rollback (expand-only, D-59: the previous release ignores the columns and the function), as
-- conduit_owner:
--   drop function invitation_lookup(text);
--   alter table invitations drop constraint invitations_token_hash_check,
--     drop column token_hash, drop column sent_at;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Rolling back invalidates every invite link that was sent; admins resend them afterwards.
-- ---------------------------------------------------------------------------------------------

-- invitation_lookup() sets app.invitation_token_hash for its own duration only; this policy lets
-- the owner role, and no other, read the row with that exact hash.
CREATE POLICY invitations_lookup ON invitations FOR SELECT TO conduit_owner
  USING (token_hash = nullif(current_setting('app.invitation_token_hash', true), ''));--> statement-breakpoint

CREATE FUNCTION invitation_lookup(p_token_hash text)
  RETURNS TABLE (id text, org_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.invitation_token_hash', p_token_hash, true);
  RETURN QUERY
    SELECT i.id, i.org_id FROM invitations i WHERE i.token_hash = p_token_hash;
  PERFORM set_config('app.invitation_token_hash', '', true);
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION invitation_lookup(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION invitation_lookup(text) TO conduit_app;
