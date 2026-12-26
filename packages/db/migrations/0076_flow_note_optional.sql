-- The change note on a flow version is optional (FR-66, D-352): publishing without one stores ''.
-- The check still asked for at least one character, so every publish without a note failed.
--
-- Rollback, as weir_owner (NOT VALID keeps versions already published without a note, which cannot
-- be edited: a trigger keeps versions immutable):
--   alter table flow_versions drop constraint flow_versions_note_check;
--   alter table flow_versions add constraint flow_versions_note_check
--     check (length(note) between 1 and 500) not valid;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
ALTER TABLE "flow_versions" DROP CONSTRAINT "flow_versions_note_check";--> statement-breakpoint
ALTER TABLE "flow_versions" ADD CONSTRAINT "flow_versions_note_check" CHECK (length("flow_versions"."note") <= 500);
