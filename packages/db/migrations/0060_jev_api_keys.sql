-- Jev API keys (D-309): Jev is TypeSafe's decision model, an external service with an API key,
-- not an in-house rules engine (D-256 is superseded on that point). The organisation's key is
-- sealed by the vault for `decision_engine:jev` and stored on its `decision_engines` row with the
-- last four characters as the hint and the model Jev answers with (`jev-latest` or a pinned
-- version). Rows from the 0059 backfill have no key: Settings > Model providers shows "Needs an
-- API key", and decision agents skip their turns until a key is added.
--
-- Also: `agent_turns.provider` may be 'jev' (a decision agent's turn that asked Jev, with its
-- tokens and cost); `steps.type` may be 'jev' (the Jev decision flow step) and `steps.port` may be
-- 'yes', 'no', 'other' or 'choice:<option>' (its routing ports).
--
-- Rollback (expand-only, D-59: the previous release ignores the new columns, but would refuse to
-- read 'jev' steps and turns; roll back only before any Jev step ran), as weir_owner:
--   revoke update (encrypted_key, key_hint, key_set_at, model) on decision_engines from weir_app;
--   alter table decision_engines drop constraint decision_engines_key_check,
--     drop constraint decision_engines_key_hint_check, drop constraint decision_engines_model_check,
--     drop column encrypted_key, drop column key_hint, drop column key_set_at, drop column model;
--   alter table agent_turns drop constraint agent_turns_provider_check, add constraint
--     agent_turns_provider_check check (provider is null or provider in
--     ('anthropic', 'openai', 'google', 'mistral', 'azure'));
--   alter table steps drop constraint steps_type_check, add constraint steps_type_check check
--     (type in (... the 0042 list ...)), drop constraint steps_port_check, add constraint
--     steps_port_check check (port is null or port in ('out', 'true', 'false', 'approved', 'rejected'));
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Ledger entries of the two new types (decision_engine.key_set, decision_engine.updated) remain
-- and read as configuration entries.

ALTER TABLE "agent_turns" DROP CONSTRAINT "agent_turns_provider_check";--> statement-breakpoint
ALTER TABLE "steps" DROP CONSTRAINT "steps_type_check";--> statement-breakpoint
ALTER TABLE "steps" DROP CONSTRAINT "steps_port_check";--> statement-breakpoint
ALTER TABLE "decision_engines" ADD COLUMN "encrypted_key" text;--> statement-breakpoint
ALTER TABLE "decision_engines" ADD COLUMN "key_hint" text;--> statement-breakpoint
ALTER TABLE "decision_engines" ADD COLUMN "key_set_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "decision_engines" ADD COLUMN "model" text DEFAULT 'jev-latest' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_provider_check" CHECK ("agent_turns"."provider" is null or "agent_turns"."provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure', 'jev'));--> statement-breakpoint
ALTER TABLE "decision_engines" ADD CONSTRAINT "decision_engines_key_check" CHECK (("decision_engines"."encrypted_key" is null) = ("decision_engines"."key_hint" is null) and ("decision_engines"."encrypted_key" is null) = ("decision_engines"."key_set_at" is null));--> statement-breakpoint
ALTER TABLE "decision_engines" ADD CONSTRAINT "decision_engines_key_hint_check" CHECK ("decision_engines"."key_hint" is null or length("decision_engines"."key_hint") between 1 and 8);--> statement-breakpoint
ALTER TABLE "decision_engines" ADD CONSTRAINT "decision_engines_model_check" CHECK ("model" ~ '^jev-(latest|preview|[0-9]{1,3}[.][0-9]{1,3}[.][0-9]{1,3})$');--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_type_check" CHECK ("type" in ('trigger', 'record', 'http', 'message', 'code', 'agent', 'knowledge', 'condition', 'delay', 'wait', 'approval', 'emit', 'mcp', 'subflow', 'foreach', 'handoff', 'jev'));--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_port_check" CHECK ("port" is null or "port" in ('out', 'true', 'false', 'approved', 'rejected', 'yes', 'no', 'other') or "port" ~ '^choice:[a-z][a-z0-9_]{0,39}$');
--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- Grants. 0059 gave weir_app SELECT, INSERT and DELETE only (a row never changed). Adding or
-- rotating the key and changing the model now update the row: only these columns (the
-- updated_at trigger sets updated_at itself). Engine and organisation never change.
GRANT UPDATE (encrypted_key, key_hint, key_set_at, model) ON decision_engines TO weir_app;--> statement-breakpoint

COMMENT ON COLUMN decision_engines.encrypted_key IS
  'D-309: the engine API key sealed by the vault for decision_engine:<engine>; never returned.';--> statement-breakpoint
COMMENT ON COLUMN decision_engines.key_hint IS
  'D-309: the key''s last four characters, for the console; never in the ledger.';--> statement-breakpoint
COMMENT ON COLUMN decision_engines.model IS
  'D-309: the Jev model the organisation uses (jev-latest, jev-preview or jev-x.y.z).';
