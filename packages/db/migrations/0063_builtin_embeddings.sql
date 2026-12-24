-- Built-in embedding model (D-318).
--
-- Weir's own embedding model, intfloat/multilingual-e5-small served by the internal `embeddings`
-- container, is recorded as `local/multilingual-e5-small` (384 dimensions, zero-padded to 1536
-- like the others, D-121). This widens the three checks that list embedding providers so the
-- chunks, the sources' model of record and the organisation's setting accept `local`. No data
-- changes; RLS is unchanged.
--
-- Rollback (only once no row uses `local`), as weir_owner:
--   update org_settings set embedding_provider = null, embedding_model = null
--     where embedding_provider = 'local';
--   re-index sources whose chunks are `local/…` with a provider model, then restore the three
--   checks from 0013 (the provider lists without `local`);
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "knowledge_chunks" DROP CONSTRAINT "knowledge_chunks_embedding_model_check";--> statement-breakpoint
ALTER TABLE "knowledge_sources" DROP CONSTRAINT "knowledge_sources_embedding_check";--> statement-breakpoint
ALTER TABLE "org_settings" DROP CONSTRAINT "org_settings_embedding_check";--> statement-breakpoint
ALTER TABLE "knowledge_chunks" ADD CONSTRAINT "knowledge_chunks_embedding_model_check" CHECK ("embedding_model" ~ '^(local|openai|azure|google|mistral)/[A-Za-z0-9._:-]{1,100}$');--> statement-breakpoint
ALTER TABLE "knowledge_sources" ADD CONSTRAINT "knowledge_sources_embedding_check" CHECK (("embedding_model" is null) = ("embedding_dimensions" is null)
        and ("embedding_model" is null or "embedding_model" ~ '^(local|openai|azure|google|mistral)/[A-Za-z0-9._:-]{1,100}$')
        and ("embedding_dimensions" is null or "embedding_dimensions" between 1 and 1536));--> statement-breakpoint
ALTER TABLE "org_settings" ADD CONSTRAINT "org_settings_embedding_check" CHECK (("embedding_provider" is null) = ("embedding_model" is null)
        and ("embedding_provider" is null or "embedding_provider" in ('local', 'openai', 'azure', 'google', 'mistral'))
        and ("embedding_model" is null or length("embedding_model") between 1 and 100));