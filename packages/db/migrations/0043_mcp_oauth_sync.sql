-- Outbound MCP connections: OAuth sign-in (D-300, D-301) and automatic re-sync (D-302).
--
-- mcp_connections may now use auth_kind 'oauth_authorization_code' ("OAuth (sign in)"): the
-- discovered endpoints, the client and the access and refresh tokens are sealed in config_enc like
-- every other credential (purpose mcp-connection:<id>); signed_in_at says, without opening it,
-- whether Weir holds a sign-in (null before the first sign-in and once it expired).
-- mcp_sync_targets() lists the connected connections for the engine's mcp.sync cron (IDs only),
-- as hubspot_poll_targets() does (0040).
--
-- Rollback (expand-only), as weir_owner, after deleting the connections that sign in with OAuth:
--   drop function mcp_sync_targets(); drop policy mcp_connections_sync_targets on mcp_connections;
--   alter table mcp_connections drop constraint mcp_connections_auth_kind_check,
--     drop column signed_in_at,
--     add constraint mcp_connections_auth_kind_check
--       check (auth_kind in ('none', 'bearer', 'oauth_client_credentials'));
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- The previous release ignores the column and the function; it cannot open an OAuth sign-in
-- connection's credentials, so its tools fail with "can't be opened" until the rollback above.

ALTER TABLE "mcp_connections" DROP CONSTRAINT "mcp_connections_auth_kind_check";--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD COLUMN "signed_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_auth_kind_check" CHECK ("mcp_connections"."auth_kind" in ('none', 'bearer', 'oauth_client_credentials', 'oauth_authorization_code'));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- A sign-in sets the time; a refresh that the authorisation server refuses clears it (D-301).
GRANT UPDATE (signed_in_at) ON mcp_connections TO weir_app;--> statement-breakpoint

-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY mcp_connections_sync_targets ON mcp_connections FOR SELECT TO weir_owner
  USING (current_setting('app.mcp_sync', true) = 'on');--> statement-breakpoint

-- Every connected MCP connection as (org_id, workspace_id, connection_id), for the engine's
-- `mcp.sync` cron job (D-302); IDs only. Each connection is then re-synced in withTenant().
CREATE FUNCTION mcp_sync_targets()
  RETURNS TABLE (org_id text, workspace_id text, connection_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.mcp_sync', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id, c.id FROM mcp_connections c
    WHERE c.status = 'connected' ORDER BY c.org_id, c.workspace_id, c.id;
  PERFORM set_config('app.mcp_sync', '', true);
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION mcp_sync_targets() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION mcp_sync_targets() TO weir_app;--> statement-breakpoint

COMMENT ON COLUMN mcp_connections.signed_in_at IS
  'D-301: OAuth (sign in) connections: when an admin last signed in; null before the first sign-in and once it expired.';--> statement-breakpoint
COMMENT ON FUNCTION mcp_sync_targets() IS
  'D-302: connected MCP connections for the mcp.sync cron; IDs only.';
