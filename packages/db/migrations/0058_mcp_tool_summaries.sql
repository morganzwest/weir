-- MCP tool summaries (D-305): a model-written summary of at most 10 words of what an MCP tool does,
-- shown in the flow builder's palette instead of the server's (often long) description. Made
-- once, after the tool is first enabled, with the cheapest priced chat model of the organisation's
-- first connected provider; never rewritten, even when a re-sync changes the description. The
-- call's provider, model, tokens and cost sit beside it and count in the organisation's token
-- usage (usage.ts); no text but the summary is stored and nothing goes to the ledger.
--
-- Rollback (expand-only), as weir_owner:
--   drop trigger mcp_tools_summary_guard on mcp_tools; drop function weir_mcp_tools_summary_guard();
--   alter table mcp_tools drop constraint mcp_tools_summary_check,
--     drop constraint mcp_tools_summary_provider_check, drop constraint mcp_tools_summarised_check,
--     drop column summary, drop column summary_provider, drop column summary_model,
--     drop column summary_tokens_in, drop column summary_tokens_out,
--     drop column summary_cost_micro_pence, drop column summarised_at;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- The palette then shortens every description again; the summaries' tokens leave the usage count
-- at the next nightly recount.

ALTER TABLE "mcp_tools" ADD COLUMN "summary" text;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "summary_provider" text;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "summary_model" text;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "summary_tokens_in" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "summary_tokens_out" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "summary_cost_micro_pence" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD COLUMN "summarised_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_summary_check" CHECK (coalesce(length("mcp_tools"."summary"), 0) <= 80 and coalesce(length("mcp_tools"."summary_model"), 1) between 1 and 200 and "mcp_tools"."summary_tokens_in" >= 0 and "mcp_tools"."summary_tokens_out" >= 0 and "mcp_tools"."summary_cost_micro_pence" >= 0);--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_summary_provider_check" CHECK ("mcp_tools"."summary_provider" is null or "mcp_tools"."summary_provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure'));--> statement-breakpoint
ALTER TABLE "mcp_tools" ADD CONSTRAINT "mcp_tools_summarised_check" CHECK ("mcp_tools"."summarised_at" is not null or ("mcp_tools"."summary" is null and "mcp_tools"."summary_provider" is null and "mcp_tools"."summary_model" is null and "mcp_tools"."summary_tokens_in" = 0 and "mcp_tools"."summary_tokens_out" = 0 and "mcp_tools"."summary_cost_micro_pence" = 0));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

-- Once a summary call has answered, its record never changes (D-305): the summary is not
-- rewritten and its usage cannot be edited away.
CREATE FUNCTION weir_mcp_tools_summary_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.summarised_at IS NOT NULL AND (
       NEW.summary IS DISTINCT FROM OLD.summary
       OR NEW.summary_provider IS DISTINCT FROM OLD.summary_provider
       OR NEW.summary_model IS DISTINCT FROM OLD.summary_model
       OR NEW.summary_tokens_in IS DISTINCT FROM OLD.summary_tokens_in
       OR NEW.summary_tokens_out IS DISTINCT FROM OLD.summary_tokens_out
       OR NEW.summary_cost_micro_pence IS DISTINCT FROM OLD.summary_cost_micro_pence
       OR NEW.summarised_at IS DISTINCT FROM OLD.summarised_at) THEN
    RAISE EXCEPTION 'the tool was already summarised' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER mcp_tools_summary_guard BEFORE UPDATE ON mcp_tools
  FOR EACH ROW EXECUTE FUNCTION weir_mcp_tools_summary_guard();--> statement-breakpoint

-- Grants: weir_app writes the summary columns (once, as the guard enforces). RLS is unchanged.
GRANT UPDATE (summary, summary_provider, summary_model, summary_tokens_in, summary_tokens_out,
  summary_cost_micro_pence, summarised_at) ON mcp_tools TO weir_app;--> statement-breakpoint

COMMENT ON COLUMN mcp_tools.summary IS
  'D-305: model-written summary of at most 10 words for the builder palette; written once.';
