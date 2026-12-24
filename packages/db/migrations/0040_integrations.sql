-- Integrations (D-218 HubSpot help desk channel, D-219 Microsoft Teams notifications).
--
-- hubspot_connections: a HubSpot account a workspace reads conversations and tickets from and
-- replies into; the private app token is sealed. notification_targets: Teams channels (Workflows
-- webhooks) with the notices they hear; the URL is sealed. conversation_messages may now hold
-- HubSpot replies and the ID HubSpot gave each one. hubspot_poll_targets() lists the active
-- connections for the engine's cron job (IDs only), as retention_workspaces() does (0026).
--
-- Rollback (expand-only), as weir_owner:
--   drop function hubspot_poll_targets(); drop table hubspot_connections, notification_targets;
--   alter table conversation_messages drop constraint conversation_messages_external_id_check,
--   drop constraint conversation_messages_channel_check, drop column external_id,
--   add constraint conversation_messages_channel_check check (channel in ('webchat'))
--   (only after deleting HubSpot rows);
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "hubspot_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"portal_id" text NOT NULL,
	"ui_domain" text NOT NULL,
	"token_enc" text NOT NULL,
	"reply_as_actor" text NOT NULL,
	"reply_as_name" text NOT NULL,
	"inbox_ids" text[] DEFAULT '{}'::text[] NOT NULL,
	"tickets" boolean DEFAULT true NOT NULL,
	"handoff" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"messages_after" timestamp with time zone NOT NULL,
	"tickets_after" timestamp with time zone NOT NULL,
	"last_polled_at" timestamp with time zone,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hubspot_connections_id_check" CHECK ("id" ~ '^hsc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_connections_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_connections_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_connections_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "hubspot_connections_name_check" CHECK (length("hubspot_connections"."name") between 3 and 100),
	CONSTRAINT "hubspot_connections_portal_id_check" CHECK ("portal_id" ~ '^[0-9]{1,20}$'),
	CONSTRAINT "hubspot_connections_ui_domain_check" CHECK ("ui_domain" ~ '^[a-z0-9.-]{3,100}$'),
	CONSTRAINT "hubspot_connections_token_enc_check" CHECK ("token_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("token_enc") <= 8192),
	CONSTRAINT "hubspot_connections_reply_as_check" CHECK ("reply_as_actor" ~ '^A-[0-9]{1,20}$' and length("reply_as_name") between 1 and 200),
	CONSTRAINT "hubspot_connections_inbox_ids_check" CHECK (cardinality("hubspot_connections"."inbox_ids") <= 50),
	CONSTRAINT "hubspot_connections_status_check" CHECK ("hubspot_connections"."status" in ('active', 'paused', 'failed')),
	CONSTRAINT "hubspot_connections_last_error_check" CHECK (coalesce(length("hubspot_connections"."last_error"), 0) <= 300)
);
--> statement-breakpoint
CREATE TABLE "notification_targets" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"url_enc" text NOT NULL,
	"url_host" text NOT NULL,
	"kinds" text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_delivered_at" timestamp with time zone,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_targets_id_check" CHECK ("id" ~ '^ntt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notification_targets_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notification_targets_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notification_targets_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "notification_targets_kind_check" CHECK ("notification_targets"."kind" in ('teams')),
	CONSTRAINT "notification_targets_name_check" CHECK (length("notification_targets"."name") between 3 and 100),
	CONSTRAINT "notification_targets_url_enc_check" CHECK ("url_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("url_enc") <= 16384),
	CONSTRAINT "notification_targets_url_host_check" CHECK ("url_host" ~ '^[a-z0-9.-]{3,253}$'),
	CONSTRAINT "notification_targets_kinds_check" CHECK (cardinality("kinds") between 1 and 5 and "kinds" <@ array['approval_needed', 'approval_decided', 'approval_sla_breached', 'run_failed', 'event_blocked']::text[]),
	CONSTRAINT "notification_targets_status_check" CHECK ("notification_targets"."status" in ('active', 'paused')),
	CONSTRAINT "notification_targets_last_error_check" CHECK (coalesce(length("notification_targets"."last_error"), 0) <= 300)
);
--> statement-breakpoint
ALTER TABLE "conversation_messages" DROP CONSTRAINT "conversation_messages_channel_check";--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "hubspot_connections" ADD CONSTRAINT "hubspot_connections_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_targets" ADD CONSTRAINT "notification_targets_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_targets" ADD CONSTRAINT "notification_targets_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_targets" ADD CONSTRAINT "notification_targets_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "hubspot_connections_workspace_portal_unique" ON "hubspot_connections" USING btree ("workspace_id","portal_id");--> statement-breakpoint
CREATE INDEX "hubspot_connections_org_id_idx" ON "hubspot_connections" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "notification_targets_workspace_idx" ON "notification_targets" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "notification_targets_org_id_idx" ON "notification_targets" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_external_id_check" CHECK (coalesce(length("conversation_messages"."external_id"), 0) <= 200);--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_channel_check" CHECK ("conversation_messages"."channel" in ('webchat', 'hubspot'));--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER hubspot_connections_set_updated_at BEFORE UPDATE ON hubspot_connections
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint
CREATE TRIGGER notification_targets_set_updated_at BEFORE UPDATE ON notification_targets
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE hubspot_connections ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE hubspot_connections FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY hubspot_connections_tenant ON hubspot_connections
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY hubspot_connections_poll_targets ON hubspot_connections FOR SELECT TO weir_owner
  USING (current_setting('app.hubspot_poll', true) = 'on');--> statement-breakpoint

ALTER TABLE notification_targets ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE notification_targets FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY notification_targets_tenant ON notification_targets
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Every active HubSpot connection as (org_id, workspace_id, connection_id), for the engine's
-- `hubspot.poll` cron job; IDs only. Each connection is then polled in withTenant().
CREATE FUNCTION hubspot_poll_targets()
  RETURNS TABLE (org_id text, workspace_id text, connection_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.hubspot_poll', 'on', true);
  RETURN QUERY SELECT c.org_id, c.workspace_id, c.id FROM hubspot_connections c
    WHERE c.status = 'active' ORDER BY c.org_id, c.workspace_id, c.id;
  PERFORM set_config('app.hubspot_poll', '', true);
END;
$$;--> statement-breakpoint

-- Grants. A HubSpot connection's tenant, account and creator are fixed (another account is another
-- connection); everything else changes through Developers > Integrations or the poller. A Teams
-- target's tenant, kind and creator are fixed. A delivered HubSpot reply gets HubSpot's ID once.
REVOKE ALL ON hubspot_connections FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON hubspot_connections TO weir_app;--> statement-breakpoint
GRANT UPDATE (name, ui_domain, token_enc, reply_as_actor, reply_as_name, inbox_ids, tickets,
  handoff, status, messages_after, tickets_after, last_polled_at, last_error)
  ON hubspot_connections TO weir_app;--> statement-breakpoint
REVOKE ALL ON notification_targets FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON notification_targets TO weir_app;--> statement-breakpoint
GRANT UPDATE (name, url_enc, url_host, kinds, status, last_delivered_at, last_error)
  ON notification_targets TO weir_app;--> statement-breakpoint
GRANT UPDATE (external_id) ON conversation_messages TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION hubspot_poll_targets() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION hubspot_poll_targets() TO weir_app;
