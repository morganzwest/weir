-- HubSpot channels and webhooks (D-237, D-238).
--
-- channel_accounts keeps a connected account's channel accounts as last read (an email address, a
-- WhatsApp or SMS number), so WhatsApp, SMS and email message steps know which connection can send
-- on which channel. webhooks turns on instant delivery: HubSpot calls the api, which checks the v3
-- signature with the app's client secret, sealed in webhook_secret_enc; polling continues more
-- slowly as a fallback. hubspot_webhook_tenant() finds the tenant of a connection named in a
-- webhook URL before the tenant is known (IDs only), as webhook_lookup() does for web chat (0015).
--
-- Rollback (expand-only), as weir_owner:
--   drop function hubspot_webhook_tenant(text);
--   alter table hubspot_connections drop constraint hubspot_connections_webhook_secret_check,
--   drop constraint hubspot_connections_channel_accounts_check, drop column last_webhook_at,
--   drop column webhook_secret_enc, drop column webhooks, drop column channels_read_at,
--   drop column channel_accounts;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "hubspot_connections" ADD COLUMN "channel_accounts" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "channels_read_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "webhooks" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "webhook_secret_enc" text;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD COLUMN "last_webhook_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_channel_accounts_check" CHECK (jsonb_typeof("hubspot_connections"."channel_accounts") = 'array' and jsonb_array_length("hubspot_connections"."channel_accounts") <= 200);--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_webhook_secret_check" CHECK (("webhook_secret_enc" is null or ("webhook_secret_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("webhook_secret_enc") <= 8192)) and (not "webhooks" or "webhook_secret_enc" is not null));--> statement-breakpoint

COMMENT ON COLUMN hubspot_connections.channel_accounts IS
  'D-237: channel accounts as last read from HubSpot ([{id, channelId, kind, name, inboxId, active}]); no guest data.';--> statement-breakpoint
COMMENT ON COLUMN hubspot_connections.webhook_secret_enc IS
  'D-238: the HubSpot app client secret sealed by the vault for hubspot-webhook:<id>; never selected for display.';--> statement-breakpoint

-- The tenant of a connection whose webhooks are on, for the api's POST /v1/hooks/hubspot/{id}
-- before the signature is checked; IDs only (the secret is then read in withTenant()). Uses the
-- same definer-only policy as hubspot_poll_targets() (0040).
CREATE FUNCTION hubspot_webhook_tenant(p_connection_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_connection_id IS NULL OR p_connection_id !~ '^hsc_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.hubspot_poll', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id FROM hubspot_connections c
    WHERE c.id = p_connection_id AND c.webhooks;
  PERFORM set_config('app.hubspot_poll', '', true);
END;
$$;--> statement-breakpoint

-- Grants: the channel accounts, the webhook switch, its sealed secret and the last call change
-- through Developers > Integrations, the poller and the webhook endpoint.
GRANT UPDATE (channel_accounts, channels_read_at, webhooks, webhook_secret_enc, last_webhook_at)
  ON hubspot_connections TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION hubspot_webhook_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION hubspot_webhook_tenant(text) TO weir_app;
