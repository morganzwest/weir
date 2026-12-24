CREATE TABLE "agent_turns" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"event_id" text NOT NULL,
	"correlation_id" text NOT NULL,
	"conversation_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"action" text,
	"intent" text,
	"message" text,
	"retrieved" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"contract_name" text,
	"contract_version" integer,
	"call_event_id" text,
	"reason" text,
	"reply" text,
	"reply_message_id" text,
	"provider" text,
	"model" text,
	"system_prompt_hash" text,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"fallback" boolean DEFAULT false NOT NULL,
	"pii_masked" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_turns_agent_event_unique" UNIQUE("agent_id","event_id"),
	CONSTRAINT "agent_turns_id_tenant_unique" UNIQUE("id","org_id","workspace_id"),
	CONSTRAINT "agent_turns_id_check" CHECK ("id" ~ '^turn_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_event_id_check" CHECK ("event_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_correlation_id_check" CHECK ("correlation_id" ~ '^cor_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_call_event_id_check" CHECK ("call_event_id" ~ '^evt_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_reply_message_id_check" CHECK ("reply_message_id" ~ '^msg_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_turns_status_check" CHECK ("status" in ('queued', 'running', 'completed')),
	CONSTRAINT "agent_turns_action_check" CHECK ("action" is null or "action" in ('answered', 'called_contract', 'blocked', 'over_budget', 'failed', 'skipped')),
	CONSTRAINT "agent_turns_action_status_check" CHECK (("agent_turns"."status" <> 'queued' or "agent_turns"."action" is null) and ("agent_turns"."status" <> 'completed' or "agent_turns"."action" is not null)),
	CONSTRAINT "agent_turns_intent_check" CHECK ("agent_turns"."intent" is null or "agent_turns"."intent" in ('contract', 'reply')),
	CONSTRAINT "agent_turns_conversation_id_check" CHECK ("agent_turns"."conversation_id" is null or length("agent_turns"."conversation_id") between 1 and 200),
	CONSTRAINT "agent_turns_message_check" CHECK ("agent_turns"."message" is null or length("agent_turns"."message") <= 4000),
	CONSTRAINT "agent_turns_reply_check" CHECK ("agent_turns"."reply" is null or length("agent_turns"."reply") <= 4000),
	CONSTRAINT "agent_turns_reason_check" CHECK ("agent_turns"."reason" is null or length("agent_turns"."reason") <= 1000),
	CONSTRAINT "agent_turns_retrieved_check" CHECK (jsonb_typeof("agent_turns"."retrieved") = 'array'),
	CONSTRAINT "agent_turns_contract_check" CHECK ("contract_name" is null or (length("contract_name") <= 200 and "contract_name" ~ '^[a-z0-9_]+(\.[a-z0-9_]+)+$')),
	CONSTRAINT "agent_turns_contract_version_check" CHECK ("agent_turns"."contract_version" is null or ("agent_turns"."contract_version" >= 1 and "agent_turns"."contract_name" is not null)),
	CONSTRAINT "agent_turns_provider_check" CHECK ("agent_turns"."provider" is null or "agent_turns"."provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure')),
	CONSTRAINT "agent_turns_model_check" CHECK ("agent_turns"."model" is null or length("agent_turns"."model") between 1 and 200),
	CONSTRAINT "agent_turns_system_prompt_hash_check" CHECK ("agent_turns"."system_prompt_hash" is null or "agent_turns"."system_prompt_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "agent_turns_usage_check" CHECK ("agent_turns"."tokens_in" >= 0 and "agent_turns"."tokens_out" >= 0 and "agent_turns"."cost_micro_pence" >= 0 and "agent_turns"."pii_masked" >= 0 and "agent_turns"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "conversation_messages" DROP CONSTRAINT "conversation_messages_source_check";--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD COLUMN "turn_id" text;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_call_event_id_events_id_fk" FOREIGN KEY ("call_event_id") REFERENCES "public"."events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_turns" ADD CONSTRAINT "agent_turns_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_turns_correlation_idx" ON "agent_turns" USING btree ("workspace_id","correlation_id");--> statement-breakpoint
CREATE INDEX "agent_turns_agent_created_idx" ON "agent_turns" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_turns_conversation_idx" ON "agent_turns" USING btree ("workspace_id","conversation_id","created_at") WHERE "agent_turns"."conversation_id" is not null;--> statement-breakpoint
CREATE INDEX "agent_turns_org_id_idx" ON "agent_turns" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_turn_fk" FOREIGN KEY ("turn_id","org_id","workspace_id") REFERENCES "public"."agent_turns"("id","org_id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_turn_id_check" CHECK ("turn_id" ~ '^turn_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "conversation_messages" ADD CONSTRAINT "conversation_messages_source_check" CHECK (("conversation_messages"."run_id" is null) = ("conversation_messages"."node_id" is null) and not ("conversation_messages"."run_id" is not null and "conversation_messages"."turn_id" is not null) and ("conversation_messages"."run_id" is null and "conversation_messages"."turn_id" is null) = ("conversation_messages"."idempotency_key" is null));--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.1, SPEC FR-43, FR-47, FR-48, §7.3, §10, SEC-01,
-- SEC-09, D-12, D-24, D-123). Generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the table and the column),
-- as conduit_owner:
--   alter table conversation_messages drop constraint conversation_messages_source_check;
--   delete from conversation_messages where turn_id is not null;
--   alter table conversation_messages drop column turn_id;
--   alter table conversation_messages add constraint conversation_messages_source_check check
--     ((run_id is null) = (node_id is null) and (run_id is null) = (idempotency_key is null));
--   drop function agent_turn_tenant(text); drop table agent_turns;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- and, as conduit_app, delete the queued turn jobs:
--   delete from pgboss.job where name = 'agent.turn';
-- Dropping the table loses every stored turn and its replies (the agent.turn ledger entries
-- remain, and so do the contract events the turns published).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER agent_turns_set_updated_at BEFORE UPDATE ON agent_turns
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE agent_turns ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_turns FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_turns_tenant ON agent_turns
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- D-123: a turn job carries only turn, agent and event IDs (SPEC §7.3), so the worker learns the
-- tenant through this function before it opens withTenant() (as run_tenant(), D-104). It sets
-- app.turn_lookup for its own duration only; the policy lets the owner role, and no other, read
-- the one turn with that exact ID. Only the tenant IDs leave the function.
CREATE POLICY agent_turns_tenant_lookup ON agent_turns FOR SELECT TO conduit_owner
  USING (id = nullif(current_setting('app.turn_lookup', true), ''));--> statement-breakpoint

CREATE FUNCTION agent_turn_tenant(p_turn_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_turn_id IS NULL OR p_turn_id !~ '^turn_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.turn_lookup', p_turn_id, true);
  RETURN QUERY
    SELECT t.org_id, t.workspace_id
      FROM agent_turns t
     WHERE t.id = p_turn_id;
  PERFORM set_config('app.turn_lookup', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Turns are never deleted (FR-47 activity, D-12); their identity (tenant, agent, event,
-- correlation, conversation) is fixed when the router queues them. The worker updates the outcome
-- columns; DSAR and retention (T6.2, T6.3) scrub `message` and `reply` through the same grant.
REVOKE ALL ON agent_turns FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON agent_turns TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, action, intent, message, retrieved, contract_name, contract_version,
              call_event_id, reason, reply, reply_message_id, provider, model, system_prompt_hash,
              tokens_in, tokens_out, cost_micro_pence, fallback, pii_masked, attempts, started_at,
              ended_at)
  ON agent_turns TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION agent_turn_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION agent_turn_tenant(text) TO conduit_app;
