CREATE TABLE "priced_models" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"kind" text DEFAULT 'chat' NOT NULL,
	"in_per_1k_gbp" numeric(12, 8) NOT NULL,
	"out_per_1k_gbp" numeric(12, 8) NOT NULL,
	"effective_from" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "priced_models_id_check" CHECK ("id" ~ '^prm_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "priced_models_provider_check" CHECK ("provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure')),
	CONSTRAINT "priced_models_model_check" CHECK ("model" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$'),
	CONSTRAINT "priced_models_kind_check" CHECK ("priced_models"."kind" in ('chat', 'embedding')),
	CONSTRAINT "priced_models_price_check" CHECK ("priced_models"."in_per_1k_gbp" >= 0 and "priced_models"."out_per_1k_gbp" >= 0 and ("priced_models"."kind" = 'chat' or "priced_models"."out_per_1k_gbp" = 0))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "priced_models_provider_model_from_unique" ON "priced_models" USING btree ("provider","model","effective_from");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC §10 `priced_models`, D-118). The generated DDL above is
-- unedited.
--
-- A global reference table: no org_id and no row level security, because every row is public
-- list-price data that every tenant reads. conduit_app may only SELECT. Platform admins change
-- prices with a new reviewed migration that INSERTs a row with a later effective_from (never an
-- UPDATE), so the price behind every recorded cost stays on file.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the table), as
-- conduit_owner:
--   drop table priced_models;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Recorded costs (steps.agent, agent_turns) keep their integer micro-pence values.
-- ---------------------------------------------------------------------------------------------

CREATE TRIGGER priced_models_set_updated_at BEFORE UPDATE ON priced_models
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

REVOKE ALL ON priced_models FROM PUBLIC;--> statement-breakpoint
GRANT SELECT ON priced_models TO conduit_app;--> statement-breakpoint

-- List prices effective 2026-12-01, GBP per 1,000 tokens (USD list prices at 1 USD = £0.80; the
-- prototype's prices where it has them). Embedding models have no output price.
INSERT INTO priced_models (id, provider, model, kind, in_per_1k_gbp, out_per_1k_gbp, effective_from) VALUES
  ('prm_01m936b1x8e8fv3nc4vb9bwgq0', 'anthropic', 'claude-sonnet-5-5', 'chat', 0.0024, 0.012, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xaetrs7e3c4kn16v6g', 'anthropic', 'claude-haiku-5-5', 'chat', 0.0008, 0.004, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xaetrs7e3c4kn16v6h', 'anthropic', 'claude-opus-5-5', 'chat', 0.012, 0.06, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xaetrs7e3c4kn16v6j', 'openai', 'gpt-5', 'chat', 0.001, 0.008, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xaetrs7e3c4kn16v6k', 'openai', 'gpt-5-mini', 'chat', 0.0002, 0.0016, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xaetrs7e3c4kn16v6m', 'openai', 'text-embedding-3-small', 'embedding', 0.000016, 0, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xaetrs7e3c4kn16v6n', 'google', 'gemini-2.5-pro', 'chat', 0.001, 0.008, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpw7', 'google', 'gemini-2.5-flash', 'chat', 0.00024, 0.002, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpw8', 'google', 'gemini-embedding-001', 'embedding', 0.00012, 0, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpw9', 'mistral', 'mistral-large', 'chat', 0.0016, 0.0048, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpwa', 'mistral', 'mistral-small', 'chat', 0.00008, 0.00024, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpwb', 'mistral', 'mistral-embed', 'embedding', 0.00008, 0, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpwc', 'azure', 'gpt-5', 'chat', 0.001, 0.008, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpwd', 'azure', 'gpt-5-mini', 'chat', 0.0002, 0.0016, '2026-12-01T00:00:00Z'),
  ('prm_01m936b1xbed8teyncqhpyvpwe', 'azure', 'text-embedding-3-small', 'embedding', 0.000016, 0, '2026-12-01T00:00:00Z');
