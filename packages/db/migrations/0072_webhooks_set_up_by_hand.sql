-- D-353: a Stripe or Aircall connection can use a webhook the admin adds in the provider's
-- dashboard instead of the one Weir creates through the API. The signing secret (Stripe) or token
-- (Aircall) the admin pastes is sealed in the same column as before; the Weir-made webhook's ID is
-- then null. A Stripe connection may also have no webhook yet (its address is shown after it is
-- saved), so stripe_webhook_tenant() now finds only connections with a secret, as Aircall's does.
--
-- Rollback (expand-only), as weir_owner, once no row has a null endpoint_id or secret, or a token
-- without a webhook_id:
--   restore the 0070 and 0071 checks and NOT NULLs and the 0070 stripe_webhook_tenant();
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "stripe_connections" ALTER COLUMN "endpoint_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stripe_connections" ALTER COLUMN "webhook_secret_enc" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stripe_connections" DROP CONSTRAINT "stripe_connections_endpoint_id_check";--> statement-breakpoint
ALTER TABLE "stripe_connections" DROP CONSTRAINT "stripe_connections_webhook_secret_check";--> statement-breakpoint
ALTER TABLE "stripe_connections" ADD CONSTRAINT "stripe_connections_endpoint_id_check" CHECK ("endpoint_id" is null or "endpoint_id" ~ '^we_[A-Za-z0-9]{1,250}$');--> statement-breakpoint
ALTER TABLE "stripe_connections" ADD CONSTRAINT "stripe_connections_webhook_secret_check" CHECK ("webhook_secret_enc" is null or ("webhook_secret_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("webhook_secret_enc") <= 8192));--> statement-breakpoint
ALTER TABLE "stripe_connections" ADD CONSTRAINT "stripe_connections_endpoint_secret_check" CHECK ("endpoint_id" is null or "webhook_secret_enc" is not null);--> statement-breakpoint
ALTER TABLE "aircall_connections" DROP CONSTRAINT "aircall_connections_webhook_check";--> statement-breakpoint
ALTER TABLE "aircall_connections" ADD CONSTRAINT "aircall_connections_webhook_check" CHECK (("webhook_id" is null or ("webhook_id" ~ '^[A-Za-z0-9-]{1,64}$' and "webhook_token_enc" is not null)) and ("webhook_token_enc" is null or ("webhook_token_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("webhook_token_enc") <= 8192)));--> statement-breakpoint

CREATE OR REPLACE FUNCTION stripe_webhook_tenant(p_connection_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_connection_id IS NULL OR p_connection_id !~ '^stc_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.stripe_webhook', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id FROM stripe_connections c
    WHERE c.id = p_connection_id AND c.webhook_secret_enc IS NOT NULL;
  PERFORM set_config('app.stripe_webhook', '', true);
END;
$$;--> statement-breakpoint

COMMENT ON COLUMN stripe_connections.endpoint_id IS
  'D-353: Weir''s webhook endpoint in the account; null when the admin added the endpoint in Stripe, or has not yet.';--> statement-breakpoint
COMMENT ON COLUMN aircall_connections.webhook_id IS
  'D-353: Weir''s webhook in Aircall; null when there is none or the admin added the webhook in Aircall (then only the token is set).';
