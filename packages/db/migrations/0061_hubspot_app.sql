-- Weir's HubSpot app on HubSpot's developer platform (D-313).
--
-- The app's own webhooks and its "Create Weir event" workflow action call one URL for every
-- HubSpot account (portal) that installed the app, signed with the app's client secret. The api
-- finds the connections of that portal made with "Connect with HubSpot" (auth_kind 'oauth')
-- through hubspot_app_connections() (SECURITY DEFINER, IDs only, as hubspot_webhook_tenant() in
-- 0055), then reads and writes each one in withTenant(). workflow_actions is the per-connection
-- switch "Allow HubSpot workflows to create Weir events" (on by default: installing the app is the
-- opt-in); last_workflow_action_at is the last call of the action. RLS on hubspot_connections is
-- unchanged.
--
-- Rollback (expand-only), as weir_owner:
--   drop function hubspot_app_connections(text);
--   revoke update (workflow_actions, last_workflow_action_at) on hubspot_connections from weir_app;
--   alter table hubspot_connections drop column last_workflow_action_at,
--     drop column workflow_actions;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "hubspot_connections" ADD COLUMN "workflow_actions" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "last_workflow_action_at" timestamp with time zone;--> statement-breakpoint

-- Every OAuth connection of a HubSpot account, for the api's app-level endpoints before any
-- tenant is known; IDs only, oldest first. Uses the definer-only policy of hubspot_poll_targets()
-- (0040).
CREATE FUNCTION hubspot_app_connections(p_portal_id text)
  RETURNS TABLE (org_id text, workspace_id text, connection_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_portal_id IS NULL OR p_portal_id !~ '^[0-9]{1,20}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.hubspot_poll', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id, c.id FROM hubspot_connections c
    WHERE c.portal_id = p_portal_id AND c.auth_kind = 'oauth'
    ORDER BY c.created_at, c.id
    LIMIT 100;
  PERFORM set_config('app.hubspot_poll', '', true);
END;
$$;--> statement-breakpoint

-- Grants: the switch changes through Developers > Integrations, the last call through the api.
GRANT UPDATE (workflow_actions, last_workflow_action_at) ON hubspot_connections TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION hubspot_app_connections(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION hubspot_app_connections(text) TO weir_app;
