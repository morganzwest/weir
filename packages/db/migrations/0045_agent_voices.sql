-- Shared voices (D-230) and "How this sounds" previews (D-232).
--
-- agent_voices: a workspace's named reply styles (D-222, D-231). agents.voice_id points an agent at
-- one of its own workspace (composite foreign key); with a voice, agents.reply_style holds only the
-- settings the agent changes for itself. A voice an agent points at cannot be deleted: the service
-- first gives those agents a custom copy, and deleting an agent clears its voice (D-230).
-- agent_previews: the usage of each preview (who, which agent and model, tokens, cost), never its
-- text; agent_spend_today() counts it in the agent's spend (D-232). Rows are never updated.
--
-- Rollback (expand-only), as weir_owner:
--   alter table agents drop constraint agents_voice_fk, drop constraint agents_voice_id_check,
--   drop column voice_id;  -- agents on a voice then read their overrides as a custom style
--   drop table agent_previews, agent_voices;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "agent_previews" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"tokens_in" integer DEFAULT 0 NOT NULL,
	"tokens_out" integer DEFAULT 0 NOT NULL,
	"cost_micro_pence" bigint DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_previews_id_check" CHECK ("id" ~ '^prv_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_previews_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_previews_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_previews_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_previews_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_previews_provider_check" CHECK ("agent_previews"."provider" in ('anthropic', 'openai', 'google', 'mistral', 'azure')),
	CONSTRAINT "agent_previews_model_check" CHECK (length("agent_previews"."model") between 1 and 200),
	CONSTRAINT "agent_previews_usage_check" CHECK ("agent_previews"."tokens_in" >= 0 and "agent_previews"."tokens_out" >= 0 and "agent_previews"."cost_micro_pence" >= 0)
);
--> statement-breakpoint
CREATE TABLE "agent_voices" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"style" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_voices_id_workspace_id_unique" UNIQUE("id","workspace_id"),
	CONSTRAINT "agent_voices_id_check" CHECK ("id" ~ '^voice_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_voices_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_voices_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_voices_created_by_check" CHECK ("created_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "agent_voices_name_check" CHECK (length("agent_voices"."name") between 3 and 60),
	CONSTRAINT "agent_voices_style_check" CHECK (jsonb_typeof("agent_voices"."style") = 'object')
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "voice_id" text;--> statement-breakpoint
ALTER TABLE "agent_previews" ADD CONSTRAINT "agent_previews_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_previews" ADD CONSTRAINT "agent_previews_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_previews" ADD CONSTRAINT "agent_previews_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_previews" ADD CONSTRAINT "agent_previews_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_voices" ADD CONSTRAINT "agent_voices_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_voices" ADD CONSTRAINT "agent_voices_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_voices" ADD CONSTRAINT "agent_voices_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_previews_agent_created_idx" ON "agent_previews" USING btree ("workspace_id","agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_previews_org_id_idx" ON "agent_previews" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_voices_workspace_name_unique" ON "agent_voices" USING btree ("workspace_id",lower("name"));--> statement-breakpoint
CREATE INDEX "agent_voices_org_id_idx" ON "agent_voices" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_voice_fk" FOREIGN KEY ("voice_id","workspace_id") REFERENCES "public"."agent_voices"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agents_voice_idx" ON "agents" USING btree ("voice_id") WHERE "agents"."voice_id" is not null;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_voice_id_check" CHECK ("voice_id" ~ '^voice_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint

-- updated_at maintained by the database (as in 0000). Previews are never updated.
CREATE TRIGGER agent_voices_set_updated_at BEFORE UPDATE ON agent_voices
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE agent_voices ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_voices FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_voices_tenant ON agent_voices
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

ALTER TABLE agent_previews ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE agent_previews FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY agent_previews_tenant ON agent_previews
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

COMMENT ON TABLE agent_voices IS 'D-230 shared voices: a workspace''s named reply styles.';--> statement-breakpoint
COMMENT ON COLUMN agents.voice_id IS 'D-230 the shared voice the agent uses; null for its own style.';--> statement-breakpoint
COMMENT ON TABLE agent_previews IS 'D-232 usage of "How this sounds" previews; no text is stored.';--> statement-breakpoint

-- Grants. A voice keeps its tenant and creator; its name and style change and it may be deleted.
-- Previews are inserted and read only. Agents may change their voice.
REVOKE ALL ON agent_voices, agent_previews FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON agent_voices TO weir_app;--> statement-breakpoint
GRANT UPDATE (name, style) ON agent_voices TO weir_app;--> statement-breakpoint
GRANT SELECT, INSERT ON agent_previews TO weir_app;--> statement-breakpoint
GRANT UPDATE (voice_id) ON agents TO weir_app;
