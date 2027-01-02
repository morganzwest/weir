-- ADR 0011: knowledge documents can fail as `too_complex`, when reading one went over its time or
-- memory limit (SPEC FR-51).
--
-- Rollback: nothing to undo. The previous release never writes the new code, and shows a document
-- that has it as failed, without a reason.

ALTER TABLE "knowledge_documents" DROP CONSTRAINT "knowledge_documents_error_check";--> statement-breakpoint
ALTER TABLE "knowledge_documents" ADD CONSTRAINT "knowledge_documents_error_check" CHECK (("status" = 'failed') = ("error" is not null) and ("error" is null or "error" in ('unreadable', 'empty', 'too_long', 'too_complex', 'no_embedding_provider', 'embedding_failed', 'embedding_key_refused', 'embedding_over_limit', 'no_access', 'too_large')));
