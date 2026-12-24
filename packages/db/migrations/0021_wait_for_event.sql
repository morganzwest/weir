-- T4.3, D-134: the router finds waiting runs by awaited event, match and key in the publish
-- transaction. Partial: only waiting runs are indexed.
CREATE INDEX "runs_waiting_event_idx" ON "runs" USING btree ("workspace_id",("wait_for"->>'event'),("wait_for"->>'match'),("wait_for"->>'key')) WHERE "runs"."status" = 'waiting';