-- D-256, D-257: Jev, the rules-based agent type. `agents.kind` is `llm` (every existing agent) or
-- `jev`. A Jev has no provider, model, prompt, temperature, max tokens or budget: those columns
-- become nullable, and `agents_kind_fields_check` keeps them set for `llm` and null for `jev`. Its
-- ordered rules live in `jev_rules` (validated by `jevRulesSchema` in @weir/schemas). Each turn of
-- a Jev records the rule that decided it in `agent_turns.jev_match` (rule ID, position, name,
-- action and warnings that name paths only, never values).
--
-- Expand-only (D-59): the previous release never writes a Jev and reads `llm` rows as before.
-- Rollback, as weir_owner, once no Jev exists (`delete` is not granted; soft-deleted Jev rows block
-- it too, so remove them as the owner first):
--   alter table agent_turns drop constraint agent_turns_jev_match_check;
--   alter table agent_turns drop column jev_match;
--   alter table agents drop constraint agents_kind_fields_check;
--   alter table agents drop constraint agents_kind_check;
--   alter table agents drop column jev_rules; alter table agents drop column kind;
--   alter table agents alter column provider set not null; (and model, system_prompt, temperature,
--   max_tokens, daily_budget_pence)
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
ALTER TABLE "agents" ADD COLUMN "kind" text DEFAULT 'llm' NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "jev_rules" jsonb;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "provider" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "model" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "system_prompt" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "temperature" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "max_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ALTER COLUMN "daily_budget_pence" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_kind_check" CHECK ("agents"."kind" in ('llm', 'jev'));--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_kind_fields_check" CHECK (("agents"."kind" = 'llm' and "agents"."provider" is not null and "agents"."model" is not null and "agents"."system_prompt" is not null and "agents"."temperature" is not null and "agents"."max_tokens" is not null and "agents"."daily_budget_pence" is not null and "agents"."jev_rules" is null) or ("agents"."kind" = 'jev' and "agents"."provider" is null and "agents"."model" is null and "agents"."system_prompt" is null and "agents"."temperature" is null and "agents"."max_tokens" is null and "agents"."daily_budget_pence" is null and "agents"."jev_rules" is not null and jsonb_typeof("agents"."jev_rules") = 'object'));--> statement-breakpoint
ALTER TABLE "agent_turns" ADD COLUMN "jev_match" jsonb;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_jev_match_check" CHECK ("agent_turns"."jev_match" is null or jsonb_typeof("agent_turns"."jev_match") = 'object');--> statement-breakpoint
COMMENT ON COLUMN agents.kind IS 'D-257: llm (model-driven) or jev (rules-based); fixed at creation';--> statement-breakpoint
COMMENT ON COLUMN agents.jev_rules IS 'D-256: a Jev''s ordered rules and otherwise action (jevRulesSchema); null for llm';--> statement-breakpoint
COMMENT ON COLUMN agent_turns.jev_match IS 'D-256: the Jev rule that decided the turn (jevMatchSchema); no personal data; null for llm';--> statement-breakpoint
-- Grants (RLS policies of both tables are unchanged: the new columns are on tenant rows). `kind`
-- gets no UPDATE grant, so an agent never changes type. The turn worker records the match.
GRANT UPDATE (jev_rules) ON agents TO weir_app;--> statement-breakpoint
GRANT UPDATE (jev_match) ON agent_turns TO weir_app;
