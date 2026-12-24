-- D-356: "every inbox" becomes an explicit choice. Until now an empty inbox_ids meant every
-- inbox, so a connection whose inbox picker was skipped (and every "Connect with HubSpot"
-- install) answered every inbox of the account. all_inboxes now says so; an empty inbox_ids with
-- all_inboxes off reads no inbox. Existing connections with no inboxes chosen keep reading every
-- inbox (backfilled true), so nothing changes for them on deploy.
--
-- Rollback (expand-only), as weir_owner, once no row has all_inboxes off and no inbox_ids:
--   update hubspot_connections set inbox_ids = '{}' where all_inboxes;
--   revoke update (all_inboxes) on hubspot_connections from weir_app;
--   alter table hubspot_connections drop column all_inboxes;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "hubspot_connections" ADD COLUMN "all_inboxes" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "hubspot_connections" SET "all_inboxes" = true WHERE cardinality("inbox_ids") = 0;--> statement-breakpoint
-- The app updates columns it is granted, one by one (0040, 0061).
GRANT UPDATE (all_inboxes) ON hubspot_connections TO weir_app;--> statement-breakpoint
COMMENT ON COLUMN hubspot_connections.all_inboxes IS
  'D-356: read every inbox of the account, including inboxes added later. Off with no inbox_ids: no inbox is read.';
