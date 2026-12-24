CREATE TABLE "webhook_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"webhook_id" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"signed_at" timestamp with time zone NOT NULL,
	"digest" text NOT NULL,
	"body_bytes" integer NOT NULL,
	"test" boolean DEFAULT false NOT NULL,
	"outcome" text DEFAULT 'pending' NOT NULL,
	"event_id" text,
	CONSTRAINT "webhook_deliveries_id_check" CHECK ("id" ~ '^whd_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhook_deliveries_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhook_deliveries_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhook_deliveries_webhook_id_check" CHECK ("webhook_id" ~ '^whk_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhook_deliveries_event_id_check" CHECK ("event_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhook_deliveries_digest_check" CHECK ("digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "webhook_deliveries_body_bytes_check" CHECK ("webhook_deliveries"."body_bytes" >= 0),
	CONSTRAINT "webhook_deliveries_outcome_check" CHECK ("webhook_deliveries"."outcome" in ('pending', 'accepted', 'blocked', 'duplicate'))
);
--> statement-breakpoint
ALTER TABLE "webhooks" DROP CONSTRAINT "webhooks_status_check";--> statement-breakpoint
DROP INDEX "webhooks_workspace_slug_unique";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhook_deliveries_digest_unique" ON "webhook_deliveries" USING btree ("webhook_id","digest");--> statement-breakpoint
CREATE INDEX "webhook_deliveries_recent_idx" ON "webhook_deliveries" USING btree ("webhook_id","received_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "webhook_deliveries_org_id_idx" ON "webhook_deliveries" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "webhooks_workspace_slug_unique" ON "webhooks" USING btree ("workspace_id","slug") WHERE "webhooks"."status" <> 'revoked';--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_status_check" CHECK ("webhooks"."status" in ('active', 'disabled', 'revoked'));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §10 `webhooks`, FR-113, SEC-01, SEC-08, D-40, D-124, D-165,
-- BUILD_PLAN T7.7). The generated DDL above is unedited.
--
-- webhooks gains the reversible `disabled` status; a revoked (deleted) endpoint frees its slug,
-- so the unique index becomes partial and webhook_lookup() ignores revoked rows.
-- webhook_deliveries is the replay guard and the recent deliveries list of plain webhooks: one row
-- per distinct signed request, no body. conduit_app inserts, sets the outcome and event once
-- known, and deletes rows older than seven days (pruned as deliveries arrive).
--
-- Rollback (expand-only, D-59: the previous release ignores the table and the `disabled` value),
-- as conduit_owner:
--   update webhooks set status = 'active' where status = 'disabled';
--   (and rename any duplicate slugs of revoked rows) then restore the full unique index and the
--   two-value status check; recreate webhook_lookup() from 0015; drop table webhook_deliveries;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- ---------------------------------------------------------------------------------------------

ALTER TABLE webhook_deliveries ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE webhook_deliveries FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY webhook_deliveries_tenant ON webhook_deliveries
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

REVOKE ALL ON webhook_deliveries FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON webhook_deliveries TO conduit_app;--> statement-breakpoint
GRANT UPDATE (outcome, event_id) ON webhook_deliveries TO conduit_app;--> statement-breakpoint

-- As in 0015, but a revoked endpoint is never returned: its slug may belong to a newer endpoint.
CREATE OR REPLACE FUNCTION webhook_lookup(p_workspace_id text, p_slug text)
  RETURNS TABLE (id text, org_id text, workspace_id text, event_name text, channel text,
                 secret_enc text, status text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_workspace_id IS NULL OR p_workspace_id !~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'
     OR p_slug IS NULL OR p_slug !~ '^[a-z0-9-]{3,40}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.webhook_lookup', p_workspace_id || '/' || p_slug, true);
  RETURN QUERY
    SELECT w.id, w.org_id, w.workspace_id, w.event_name, w.channel, w.secret_enc, w.status
      FROM webhooks w
     WHERE w.workspace_id = p_workspace_id AND w.slug = p_slug AND w.status <> 'revoked';
  PERFORM set_config('app.webhook_lookup', '', true);
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_lookup(text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION webhook_lookup(text, text) TO conduit_app;
