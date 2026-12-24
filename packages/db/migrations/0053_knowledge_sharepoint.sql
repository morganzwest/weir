-- SharePoint knowledge sources (D-250, D-251; SPEC FR-50, FR-51, FR-54, FR-55; D-23, D-122 follow-ups).
--
-- knowledge_sharepoint: the connection of a plug-in source (one row per SharePoint source): the
-- customer's Microsoft Entra app (directory and client IDs, the client secret sealed by the vault),
-- the site and its libraries or folders, and the sync state (Graph delta links, status, the next
-- due time, counts). knowledge_documents may now be owned by a sync (`synced`): one row per file,
-- keyed by external_id and updated in place when the file changes; a file the connection could not
-- read, or one too large, is kept without content and with acl.readable false (FR-55), so its
-- chunks never exist and retrieval's ACL filter (D-122) stays the second guard. Uploads keep their
-- content: weir_app may now update a document's content columns, but a trigger refuses that for
-- any row that is not synced. knowledge_sync_targets() lists the sources whose sync is due for the
-- engine's cron job (IDs only), as hubspot_poll_targets() does (0040).
--
-- Rollback (expand-only: the previous release never reads the new columns or table), as weir_owner,
-- after removing every SharePoint source (their documents have no content):
--   drop function knowledge_sync_targets(); drop table knowledge_sharepoint;
--   drop trigger knowledge_documents_upload_content_fixed on knowledge_documents;
--   drop function knowledge_documents_refuse_upload_change();
--   revoke update (title, content, checksum, media_type, size_bytes, acl, external_version, path,
--     seen_at) on knowledge_documents from weir_app;
--   drop index knowledge_documents_source_external_unique, knowledge_documents_source_checksum_unique;
--   create unique index knowledge_documents_source_checksum_unique on knowledge_documents (source_id, checksum);
--   alter table knowledge_documents drop constraint knowledge_documents_content_check,
--     drop constraint knowledge_documents_sync_fields_check, drop column synced,
--     drop column external_version, drop column path, drop column seen_at,
--     alter column content set not null, alter column checksum set not null;
--   restore knowledge_documents_size_check and knowledge_documents_error_check as in 0039;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "knowledge_sharepoint" (
	"source_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"directory_id" text NOT NULL,
	"client_id" text NOT NULL,
	"secret_enc" text NOT NULL,
	"site_id" text NOT NULL,
	"site_name" text NOT NULL,
	"site_url" text NOT NULL,
	"site_host" text NOT NULL,
	"targets" jsonb NOT NULL,
	"cursors" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sync_status" text DEFAULT 'idle' NOT NULL,
	"sync_error" text,
	"next_sync_at" timestamp with time zone,
	"sync_started_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_sharepoint_source_id_check" CHECK ("source_id" ~ '^ks_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sharepoint_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sharepoint_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sharepoint_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sharepoint_app_check" CHECK ("directory_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and "client_id" ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
	CONSTRAINT "knowledge_sharepoint_secret_enc_check" CHECK ("secret_enc" ~ '^cv[0-9]+\.[A-Za-z0-9_-]+$' and length("secret_enc") <= 8192),
	CONSTRAINT "knowledge_sharepoint_site_check" CHECK (length("site_id") between 1 and 300 and length("site_name") between 1 and 200
        and length("site_url") between 9 and 400 and "site_url" ~ '^https://'
        and "site_host" ~ '^[a-z0-9][a-z0-9-]{0,62}\.sharepoint\.com$'),
	CONSTRAINT "knowledge_sharepoint_targets_check" CHECK (jsonb_typeof("knowledge_sharepoint"."targets") = 'array' and jsonb_array_length("knowledge_sharepoint"."targets") between 1 and 10),
	CONSTRAINT "knowledge_sharepoint_cursors_check" CHECK (jsonb_typeof("knowledge_sharepoint"."cursors") = 'object'),
	CONSTRAINT "knowledge_sharepoint_stats_check" CHECK (jsonb_typeof("knowledge_sharepoint"."stats") = 'object'),
	CONSTRAINT "knowledge_sharepoint_sync_status_check" CHECK ("knowledge_sharepoint"."sync_status" in ('idle', 'syncing', 'failed')),
	CONSTRAINT "knowledge_sharepoint_sync_error_check" CHECK ("sync_error" is null or "sync_error" in ('auth_failed', 'forbidden', 'site_not_found', 'library_not_found', 'unavailable', 'too_many_folders'))
);
--> statement-breakpoint
ALTER TABLE "knowledge_documents" DROP CONSTRAINT "knowledge_documents_size_check";--> statement-breakpoint
ALTER TABLE "knowledge_documents" DROP CONSTRAINT "knowledge_documents_error_check";--> statement-breakpoint
DROP INDEX "knowledge_documents_source_checksum_unique";--> statement-breakpoint
ALTER TABLE "knowledge_documents" ALTER COLUMN "checksum" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ALTER COLUMN "content" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "synced" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "external_version" text;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "path" text;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD COLUMN "seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "knowledge_sharepoint" ADD CONSTRAINT "knowledge_sharepoint_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sharepoint" ADD CONSTRAINT "knowledge_sharepoint_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sharepoint" ADD CONSTRAINT "knowledge_sharepoint_source_fk" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."knowledge_sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sharepoint" ADD CONSTRAINT "knowledge_sharepoint_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "knowledge_sharepoint_org_id_idx" ON "knowledge_sharepoint" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "knowledge_sharepoint_next_sync_idx" ON "knowledge_sharepoint" USING btree ("next_sync_at");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_documents_source_external_unique" ON "knowledge_documents" USING btree ("source_id","external_id") WHERE "knowledge_documents"."synced";--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_documents_source_checksum_unique" ON "knowledge_documents" USING btree ("source_id","checksum") WHERE not "knowledge_documents"."synced";--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_content_check" CHECK (("knowledge_documents"."synced" or "knowledge_documents"."content" is not null) and ("knowledge_documents"."content" is null) = ("knowledge_documents"."checksum" is null));--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_sync_fields_check" CHECK (("knowledge_documents"."synced" or ("knowledge_documents"."external_version" is null and "knowledge_documents"."path" is null and "knowledge_documents"."seen_at" is null)) and coalesce(length("knowledge_documents"."external_version"), 0) <= 200 and coalesce(length("knowledge_documents"."path"), 0) <= 400);--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_size_check" CHECK ("knowledge_documents"."size_bytes" >= 0 and ("knowledge_documents"."content" is null or ("knowledge_documents"."size_bytes" between 1 and 10485760 and octet_length("knowledge_documents"."content") = "knowledge_documents"."size_bytes")));--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_error_check" CHECK (("status" = 'failed') = ("error" is not null) and ("error" is null or "error" in ('unreadable', 'empty', 'too_long', 'no_embedding_provider', 'embedding_failed', 'embedding_key_refused', 'embedding_over_limit', 'no_access', 'too_large')));
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SEC-01, SEC-03, D-250, D-251). Generated DDL above
-- is unedited.
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER knowledge_sharepoint_set_updated_at BEFORE UPDATE ON knowledge_sharepoint
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE knowledge_sharepoint ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE knowledge_sharepoint FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY knowledge_sharepoint_tenant ON knowledge_sharepoint
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint
-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY knowledge_sharepoint_sync_targets ON knowledge_sharepoint FOR SELECT TO weir_owner
  USING (current_setting('app.knowledge_sync', true) = 'on');--> statement-breakpoint

-- Every SharePoint source whose next sync is due, as (org_id, workspace_id, source_id), for the
-- engine's `knowledge.sync` cron job; IDs only, the longest overdue first, at most 500 per call.
-- Each source is then synced in withTenant(). Removing a source deletes its row (D-250).
CREATE FUNCTION knowledge_sync_targets()
  RETURNS TABLE (org_id text, workspace_id text, source_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.knowledge_sync', 'on', true);
  RETURN QUERY SELECT k.org_id, k.workspace_id, k.source_id FROM knowledge_sharepoint k
    WHERE k.next_sync_at IS NOT NULL AND k.next_sync_at <= now()
    ORDER BY k.next_sync_at, k.source_id
    LIMIT 500;
  PERFORM set_config('app.knowledge_sync', '', true);
END;
$$;--> statement-breakpoint

-- D-121 kept an upload's bytes fixed; a sync replaces a changed file's bytes in place so agents
-- keep its old chunks until the new ones are indexed. The new column grants below therefore come
-- with this guard: only a synced document's content, type, size, title, permissions and sync
-- fields may change. `UPDATE OF` fires only when one of those columns is set, so status and
-- progress updates never read the content.
CREATE FUNCTION knowledge_documents_refuse_upload_change()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'An uploaded document keeps its content and permissions.'
    USING ERRCODE = '42501';
END;
$$;--> statement-breakpoint
CREATE TRIGGER knowledge_documents_upload_content_fixed
  BEFORE UPDATE OF title, content, checksum, media_type, size_bytes, acl, external_version, path,
    seen_at ON knowledge_documents
  FOR EACH ROW WHEN (NOT OLD.synced) EXECUTE FUNCTION knowledge_documents_refuse_upload_change();--> statement-breakpoint

-- Grants. A connection's tenant, Entra app, site and creator are fixed (another app or site is
-- another source); the secret, the targets and the sync state change. Synced documents change in
-- place (guarded above); `synced`, the tenant and the external ID never change.
REVOKE ALL ON knowledge_sharepoint FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON knowledge_sharepoint TO weir_app;--> statement-breakpoint
GRANT UPDATE (secret_enc, site_name, targets, cursors, sync_status, sync_error, next_sync_at,
  sync_started_at, last_synced_at, stats)
  ON knowledge_sharepoint TO weir_app;--> statement-breakpoint
GRANT UPDATE (title, content, checksum, media_type, size_bytes, acl, external_version, path, seen_at)
  ON knowledge_documents TO weir_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION knowledge_sync_targets() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION knowledge_sync_targets() TO weir_app;
