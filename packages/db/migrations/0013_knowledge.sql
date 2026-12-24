CREATE TABLE "knowledge_chunks" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"source_id" text NOT NULL,
	"document_id" text NOT NULL,
	"ordinal" integer NOT NULL,
	"title" text NOT NULL,
	"text" text NOT NULL,
	"tokens" integer NOT NULL,
	"tsv" "tsvector" GENERATED ALWAYS AS (setweight(to_tsvector('english'::regconfig, title), 'A') || setweight(to_tsvector('english'::regconfig, text), 'B')) STORED,
	"embedding" vector(1536) NOT NULL,
	"embedding_model" text NOT NULL,
	"embedding_dimensions" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_chunks_id_check" CHECK ("id" ~ '^chk_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_chunks_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_chunks_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_chunks_source_id_check" CHECK ("source_id" ~ '^ks_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_chunks_document_id_check" CHECK ("document_id" ~ '^kdoc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_chunks_ordinal_check" CHECK ("knowledge_chunks"."ordinal" >= 0),
	CONSTRAINT "knowledge_chunks_title_check" CHECK (length("knowledge_chunks"."title") between 1 and 300),
	CONSTRAINT "knowledge_chunks_text_check" CHECK (length("knowledge_chunks"."text") between 1 and 20000),
	CONSTRAINT "knowledge_chunks_tokens_check" CHECK ("knowledge_chunks"."tokens" between 1 and 10000),
	CONSTRAINT "knowledge_chunks_embedding_model_check" CHECK ("embedding_model" ~ '^(openai|azure|google|mistral)/[A-Za-z0-9._:-]{1,100}$'),
	CONSTRAINT "knowledge_chunks_embedding_dimensions_check" CHECK ("knowledge_chunks"."embedding_dimensions" between 1 and 1536)
);
--> statement-breakpoint
CREATE TABLE "knowledge_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"source_id" text NOT NULL,
	"external_id" text NOT NULL,
	"title" text NOT NULL,
	"acl" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"checksum" text NOT NULL,
	"media_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"content" "bytea" NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"progress" integer DEFAULT 0 NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"text_chars" integer DEFAULT 0 NOT NULL,
	"embedding_tokens" integer DEFAULT 0 NOT NULL,
	"embedding_cost_micro_pence" integer,
	"indexed_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_documents_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "knowledge_documents_id_check" CHECK ("id" ~ '^kdoc_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_documents_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_documents_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_documents_source_id_check" CHECK ("source_id" ~ '^ks_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_documents_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_documents_external_id_check" CHECK (length("knowledge_documents"."external_id") between 1 and 200),
	CONSTRAINT "knowledge_documents_title_check" CHECK (length("knowledge_documents"."title") between 1 and 200),
	CONSTRAINT "knowledge_documents_acl_check" CHECK (jsonb_typeof("knowledge_documents"."acl") = 'object'),
	CONSTRAINT "knowledge_documents_checksum_check" CHECK ("knowledge_documents"."checksum" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "knowledge_documents_media_type_check" CHECK ("media_type" in ('text/plain', 'text/markdown', 'text/html', 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')),
	CONSTRAINT "knowledge_documents_size_check" CHECK ("knowledge_documents"."size_bytes" between 1 and 10485760 and octet_length("knowledge_documents"."content") = "knowledge_documents"."size_bytes"),
	CONSTRAINT "knowledge_documents_status_check" CHECK ("status" in ('queued', 'indexing', 'indexed', 'failed')),
	CONSTRAINT "knowledge_documents_error_check" CHECK (("status" = 'failed') = ("error" is not null) and ("error" is null or "error" in ('unreadable', 'empty', 'too_long', 'no_embedding_provider', 'embedding_failed'))),
	CONSTRAINT "knowledge_documents_progress_check" CHECK ("knowledge_documents"."progress" between 0 and 100),
	CONSTRAINT "knowledge_documents_counts_check" CHECK ("knowledge_documents"."generation" >= 1 and "knowledge_documents"."chunk_count" >= 0 and "knowledge_documents"."text_chars" >= 0 and "knowledge_documents"."embedding_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE "knowledge_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"kind" text DEFAULT 'upload' NOT NULL,
	"plugin" text,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'indexing' NOT NULL,
	"progress" integer DEFAULT 0 NOT NULL,
	"doc_count" integer DEFAULT 0 NOT NULL,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"index_generation" integer DEFAULT 1 NOT NULL,
	"embedding_model" text,
	"embedding_dimensions" integer,
	"last_synced_at" timestamp with time zone,
	"created_by" text,
	"deleted_at" timestamp with time zone,
	"deleted_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "knowledge_sources_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "knowledge_sources_id_check" CHECK ("id" ~ '^ks_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sources_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sources_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sources_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sources_deleted_by_check" CHECK ("deleted_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "knowledge_sources_name_check" CHECK (length("knowledge_sources"."name") between 1 and 120),
	CONSTRAINT "knowledge_sources_kind_check" CHECK ("knowledge_sources"."kind" in ('upload', 'plugin', 'live')),
	CONSTRAINT "knowledge_sources_plugin_check" CHECK (("knowledge_sources"."kind" = 'upload') = ("knowledge_sources"."plugin" is null) and ("knowledge_sources"."plugin" is null or length("knowledge_sources"."plugin") between 1 and 80)),
	CONSTRAINT "knowledge_sources_config_check" CHECK (jsonb_typeof("knowledge_sources"."config") = 'object'),
	CONSTRAINT "knowledge_sources_status_check" CHECK ("status" in ('indexing', 'indexed', 'failed', 'connected')),
	CONSTRAINT "knowledge_sources_progress_check" CHECK ("knowledge_sources"."progress" between 0 and 100),
	CONSTRAINT "knowledge_sources_counts_check" CHECK ("knowledge_sources"."doc_count" >= 0 and "knowledge_sources"."chunk_count" >= 0 and "knowledge_sources"."index_generation" >= 1),
	CONSTRAINT "knowledge_sources_embedding_check" CHECK (("embedding_model" is null) = ("embedding_dimensions" is null)
        and ("embedding_model" is null or "embedding_model" ~ '^(openai|azure|google|mistral)/[A-Za-z0-9._:-]{1,100}$')
        and ("embedding_dimensions" is null or "embedding_dimensions" between 1 and 1536)),
	CONSTRAINT "knowledge_sources_deleted_by_check_set" CHECK ("knowledge_sources"."deleted_by" is null or "knowledge_sources"."deleted_at" is not null)
);
--> statement-breakpoint
ALTER TABLE "org_settings" ADD COLUMN "embedding_provider" text;--> statement-breakpoint
ALTER TABLE "org_settings" ADD COLUMN "embedding_model" text;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_document_fk" FOREIGN KEY ("document_id","workspace_id") REFERENCES "public"."knowledge_documents"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_source_fk" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."knowledge_sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_source_fk" FOREIGN KEY ("source_id","workspace_id") REFERENCES "public"."knowledge_sources"("id","workspace_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_chunks_document_ordinal_unique" ON "knowledge_chunks" USING btree ("document_id","ordinal");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_source_idx" ON "knowledge_chunks" USING btree ("source_id");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_org_id_idx" ON "knowledge_chunks" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_tsv_idx" ON "knowledge_chunks" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "knowledge_chunks_embedding_idx" ON "knowledge_chunks" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_documents_source_checksum_unique" ON "knowledge_documents" USING btree ("source_id","checksum");--> statement-breakpoint
CREATE INDEX "knowledge_documents_source_idx" ON "knowledge_documents" USING btree ("source_id","status");--> statement-breakpoint
CREATE INDEX "knowledge_documents_org_id_idx" ON "knowledge_documents" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "knowledge_sources_workspace_name_unique" ON "knowledge_sources" USING btree ("workspace_id",lower("name")) WHERE "knowledge_sources"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "knowledge_sources_org_id_idx" ON "knowledge_sources" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "org_settings" ADD CONSTRAINT "org_settings_embedding_check" CHECK (("embedding_provider" is null) = ("embedding_model" is null)
        and ("embedding_provider" is null or "embedding_provider" in ('openai', 'azure', 'google', 'mistral'))
        and ("embedding_model" is null or length("embedding_model") between 1 and 100));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-50..54, §7.3, §10, SEC-01, D-12, D-120,
-- D-121). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the tables and columns), as
-- conduit_owner:
--   alter table agent_knowledge drop constraint agent_knowledge_source_fk;
--   drop function knowledge_source_tenant(text);
--   drop table knowledge_chunks; drop table knowledge_documents; drop table knowledge_sources;
--   alter table org_settings drop constraint org_settings_embedding_check,
--     drop column embedding_provider, drop column embedding_model;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the tables loses every uploaded document and index (ledger entries remain); grants of
-- sources to agents must be removed first (agent_knowledge rows).
-- ---------------------------------------------------------------------------------------------

-- D-120: agent_knowledge (T3.5) points at a source of the same workspace. Sources are soft-deleted
-- (D-12) and removal deletes the grants first, so the reference never dangles.
ALTER TABLE agent_knowledge ADD CONSTRAINT agent_knowledge_source_fk
  FOREIGN KEY (source_id, workspace_id) REFERENCES knowledge_sources (id, workspace_id)
  ON DELETE RESTRICT;--> statement-breakpoint

-- updated_at maintained by the database (as in 0000). Chunks are never updated.
CREATE TRIGGER knowledge_sources_set_updated_at BEFORE UPDATE ON knowledge_sources
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint
CREATE TRIGGER knowledge_documents_set_updated_at BEFORE UPDATE ON knowledge_documents
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE knowledge_sources ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE knowledge_sources FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY knowledge_sources_tenant ON knowledge_sources
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE knowledge_documents ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE knowledge_documents FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY knowledge_documents_tenant ON knowledge_documents
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE knowledge_chunks ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE knowledge_chunks FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY knowledge_chunks_tenant ON knowledge_chunks
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- D-121: an ingest job carries only source, document and generation (SPEC §7.3), so the worker
-- learns the tenant through this function before it opens withTenant() (as run_tenant(), D-104).
-- It sets app.source_lookup for its own duration only; the policy lets the owner role, and no
-- other, read the one source with that exact ID. Only the tenant IDs leave the function.
CREATE POLICY knowledge_sources_tenant_lookup ON knowledge_sources FOR SELECT TO conduit_owner
  USING (id = nullif(current_setting('app.source_lookup', true), ''));--> statement-breakpoint

CREATE FUNCTION knowledge_source_tenant(p_source_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_source_id IS NULL OR p_source_id !~ '^ks_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.source_lookup', p_source_id, true);
  RETURN QUERY
    SELECT s.org_id, s.workspace_id
      FROM knowledge_sources s
     WHERE s.id = p_source_id;
  PERFORM set_config('app.source_lookup', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Sources are soft-deleted (D-12) and keep their identity; documents are deleted with
-- their source's removal (chunks cascade); chunks are inserted and deleted, never updated.
REVOKE ALL ON knowledge_sources, knowledge_documents, knowledge_chunks FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON knowledge_sources TO conduit_app;--> statement-breakpoint
GRANT UPDATE (name, status, progress, doc_count, chunk_count, index_generation, embedding_model,
              embedding_dimensions, last_synced_at, deleted_at, deleted_by)
  ON knowledge_sources TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON knowledge_documents TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, error, progress, generation, chunk_count, text_chars, embedding_tokens,
              embedding_cost_micro_pence, indexed_at)
  ON knowledge_documents TO conduit_app;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON knowledge_chunks TO conduit_app;--> statement-breakpoint
GRANT UPDATE (embedding_provider, embedding_model) ON org_settings TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION knowledge_source_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION knowledge_source_tenant(text) TO conduit_app;
