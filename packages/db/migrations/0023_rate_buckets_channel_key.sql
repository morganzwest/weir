ALTER TABLE "rate_buckets" DROP CONSTRAINT "rate_buckets_key_check";--> statement-breakpoint
ALTER TABLE "rate_buckets" ADD CONSTRAINT "rate_buckets_key_check" CHECK ("key" ~ '^(workspace|(api_key|agent|webhook|channel):[a-z]+_[0-7][0-9a-hjkmnp-tv-z]{25})$');--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC FR-22 #5, D-131, D-139). The generated DDL above is unedited.
--
-- Channels (web chat, the Playground) get their own bucket key `channel:<source id>` instead of
-- sharing `webhook:<id>`. Widening the check only admits a new prefix; existing rows stay valid.
--
-- Rollback (expand-only, D-59: the previous release never writes `channel:` keys), as
-- conduit_owner:
--   delete from rate_buckets where key like 'channel:%';
--   alter table rate_buckets drop constraint rate_buckets_key_check;
--   alter table rate_buckets add constraint rate_buckets_key_check
--     check ("key" ~ '^(workspace|(api_key|agent|webhook):[a-z]+_[0-7][0-9a-hjkmnp-tv-z]{25})$');
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Deleting `channel:` buckets only refills them; no event, run or ledger entry is affected.
-- ---------------------------------------------------------------------------------------------
