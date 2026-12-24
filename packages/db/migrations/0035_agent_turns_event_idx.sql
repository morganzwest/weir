-- Event sheet "What it triggered" and the Events table agent indicator read an event's agent turns by
-- (workspace_id, event_id). Index-only DDL on an existing table: no RLS change.
CREATE INDEX "agent_turns_event_idx" ON "agent_turns" USING btree ("workspace_id","event_id");