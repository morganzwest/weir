CREATE TABLE "webhooks" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"event_name" text NOT NULL,
	"channel" text,
	"secret_enc" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"received_count" integer DEFAULT 0 NOT NULL,
	"last_received_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhooks_id_check" CHECK ("id" ~ '^whk_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhooks_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhooks_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhooks_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "webhooks_name_check" CHECK (length("webhooks"."name") between 3 and 100),
	CONSTRAINT "webhooks_slug_check" CHECK ("slug" ~ '^[a-z0-9-]{3,40}$'),
	CONSTRAINT "webhooks_event_name_check" CHECK ("event_name" ~ '^[a-z0-9_]+(\.[a-z0-9_]+)+$' and length("event_name") <= 200),
	CONSTRAINT "webhooks_channel_check" CHECK ("webhooks"."channel" is null or "webhooks"."channel" in ('webchat')),
	CONSTRAINT "webhooks_channel_event_check" CHECK ("webhooks"."channel" is null or "webhooks"."event_name" = 'guest.message.received'),
	CONSTRAINT "webhooks_status_check" CHECK ("webhooks"."status" in ('active', 'revoked')),
	CONSTRAINT "webhooks_received_count_check" CHECK ("webhooks"."received_count" >= 0),
	CONSTRAINT "webhooks_secret_enc_check" CHECK ("secret_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("secret_enc") <= 8192)
);
--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhooks" ADD CONSTRAINT "webhooks_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "webhooks_workspace_slug_unique" ON "webhooks" USING btree ("workspace_id","slug");--> statement-breakpoint
CREATE INDEX "webhooks_org_id_idx" ON "webhooks" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "events_conversation_idx" ON "events" USING btree ("workspace_id",("meta"->>'conversationId'),"ts") WHERE "events"."meta" ? 'conversationId';--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §10 `webhooks`, FR-113, SEC-01, SEC-03, SEC-08, D-13, D-78,
-- D-124). The generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the table and the index),
-- as conduit_owner:
--   drop function webhook_lookup(text, text); drop table webhooks;
--   drop index events_conversation_idx;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping `webhooks` loses every signing secret: senders then get 404 until new endpoints exist.
-- Events, replies and ledger entries remain.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER webhooks_set_updated_at BEFORE UPDATE ON webhooks
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE webhooks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE webhooks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY webhooks_tenant ON webhooks
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- D-124: verifying a signed delivery needs the endpoint's sealed secret before the tenant is known
-- (the request names only the workspace and the slug, D-13). webhook_lookup() (SECURITY DEFINER,
-- owned by conduit_owner) sets app.webhook_lookup to '<workspace>/<slug>' for its own duration
-- only, and this policy lets the owner role, and no other, read the one row it names.
CREATE POLICY webhooks_lookup ON webhooks FOR SELECT TO conduit_owner
  USING (workspace_id || '/' || slug = nullif(current_setting('app.webhook_lookup', true), ''));--> statement-breakpoint

-- Returns the endpoint with this workspace and slug, from any tenant, with the sealed secret the
-- caller opens and compares in constant time. Malformed input returns nothing without touching
-- the table. The setting is cleared before the function returns.
CREATE FUNCTION webhook_lookup(p_workspace_id text, p_slug text)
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
     WHERE w.workspace_id = p_workspace_id AND w.slug = p_slug;
  PERFORM set_config('app.webhook_lookup', '', true);
END;
$$;--> statement-breakpoint

-- Grants. The sealed secret is readable only through webhook_lookup(): conduit_app selects every
-- other column. Tenant, slug, event name and channel are fixed at creation; the application
-- renames, rotates, revokes and counts deliveries. Webhooks are revoked, never deleted (the ledger
-- and event sources refer to them).
REVOKE ALL ON webhooks FROM PUBLIC;--> statement-breakpoint
GRANT SELECT (id, org_id, workspace_id, name, slug, event_name, channel, status, received_count,
              last_received_at, created_by, created_at, updated_at)
  ON webhooks TO conduit_app;--> statement-breakpoint
GRANT INSERT ON webhooks TO conduit_app;--> statement-breakpoint
GRANT UPDATE (name, secret_enc, status, received_count, last_received_at) ON webhooks TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION webhook_lookup(text, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION webhook_lookup(text, text) TO conduit_app;
