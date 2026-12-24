-- D-272, D-273: replies written live. While the model streams a reply into a web chat or Playground
-- conversation, the turn worker keeps the text written so far on the turn (throttled, at most one
-- update per 150 ms) and wakes the workspace's live streams with the turn ID only; the console and
-- the widget fetch the text through permission-checked reads. The text is unmasked guest-facing
-- copy (personal data, SEC-09): it is kept only while `writing` and emptied when the conversation
-- message replaces it (`done`) or the stream fails part way (`discarded`), so DSAR and retention
-- have nothing more to scrub. Existing turns never streamed (null).
--
-- Rollback: alter table agent_turns drop column stream_text, drop column stream_state;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">.
ALTER TABLE "agent_turns" ADD COLUMN "stream_text" text;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD COLUMN "stream_state" text;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_stream_state_check" CHECK ("stream_state" is null or "stream_state" in ('writing', 'done', 'discarded'));--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_stream_text_check" CHECK ("agent_turns"."stream_text" is null or (coalesce("agent_turns"."stream_state", '') = 'writing' and length("agent_turns"."stream_text") <= 4000));--> statement-breakpoint
COMMENT ON COLUMN "agent_turns"."stream_text" IS 'D-272: the reply written so far while it streams (personal data); null unless stream_state is writing.';--> statement-breakpoint
COMMENT ON COLUMN "agent_turns"."stream_state" IS 'D-272: null (never streamed), writing, done (replaced by the message) or discarded (failed part way).';--> statement-breakpoint
-- The worker writes both as it streams; RLS (agent_turns_tenant) already scopes them.
GRANT UPDATE (stream_text, stream_state) ON agent_turns TO weir_app;
