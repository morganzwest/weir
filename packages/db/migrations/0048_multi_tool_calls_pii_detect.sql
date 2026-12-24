-- D-267: an agent turn may call several connector tools before it answers. `agents.max_tool_calls`
-- is the per-agent limit (1 to 8, default 3) saved from the Configuration tab; every tool call of
-- a turn is recorded in order in `agent_turns.tool_calls` (contract, version, call event, kind and
-- outcome; never arguments or results, D-95). Existing turns read as no recorded calls and keep
-- their single `contract_name` and `call_event_id`.
-- D-268: `policies.pii_detect` turns on the local free-text personal data detector beside the
-- field list (off by default). `policies` already grants UPDATE on the whole table.
--
-- Rollback (expand-only), as weir_owner:
--   alter table agent_turns drop constraint agent_turns_tool_calls_check, drop column tool_calls;
--   alter table agents drop constraint agents_max_tool_calls_check, drop column max_tool_calls;
--   alter table policies drop column pii_detect;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "agent_turns" ADD COLUMN "tool_calls" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "max_tool_calls" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "policies" ADD COLUMN "pii_detect" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_tool_calls_check" CHECK (jsonb_typeof("agent_turns"."tool_calls") = 'array' and jsonb_array_length("agent_turns"."tool_calls") <= 8);--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_max_tool_calls_check" CHECK ("agents"."max_tool_calls" between 1 and 8);--> statement-breakpoint
-- The turn worker saves the calls with the rest of the decision; the Configuration tab sets the limit.
GRANT UPDATE (tool_calls) ON agent_turns TO weir_app;--> statement-breakpoint
GRANT UPDATE (max_tool_calls) ON agents TO weir_app;
