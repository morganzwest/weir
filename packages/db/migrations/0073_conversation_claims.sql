-- Which conversations an agent answers (D-355, FR-23 as amended).
--
-- agents.inbox_keys: the HubSpot inboxes an agent answers (`hubspot:<portalId>:<inboxId>`; empty
-- answers every inbox). agents.takes_turns and agents.turn_priority: agents that take turns share
-- a conversation so only one of them answers it, the lowest priority number first.
-- conversation_claims: which agent that takes turns holds a conversation; the router writes it in
-- the publish transaction and a hand-off to people deletes it. Existing agents keep today's
-- behaviour (no inboxes, not taking turns).
--
-- Rollback (expand-only), as weir_owner:
--   drop table conversation_claims;
--   alter table agents drop column inbox_keys, drop column takes_turns, drop column turn_priority;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

CREATE TABLE "conversation_claims" (
	"workspace_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"org_id" text NOT NULL,
	"agent_id" text NOT NULL,
	"last_turn_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_claims_pkey" PRIMARY KEY("workspace_id","conversation_id"),
	CONSTRAINT "conversation_claims_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_claims_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_claims_agent_id_check" CHECK ("agent_id" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "conversation_claims_conversation_check" CHECK (length("conversation_claims"."conversation_id") between 1 and 200)
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "inbox_keys" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "takes_turns" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "turn_priority" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_claims" ADD CONSTRAINT "conversation_claims_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_claims" ADD CONSTRAINT "conversation_claims_agent_fk" FOREIGN KEY ("agent_id","workspace_id") REFERENCES "public"."agents"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_claims" ADD CONSTRAINT "conversation_claims_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "conversation_claims_agent_idx" ON "conversation_claims" USING btree ("workspace_id","agent_id");--> statement-breakpoint
CREATE INDEX "conversation_claims_org_id_idx" ON "conversation_claims" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_inbox_keys_check" CHECK (cardinality("inbox_keys") <= 50 and array_to_string("inbox_keys", ',') ~ '^(hubspot:[0-9]{1,20}:[0-9]{1,30}(,hubspot:[0-9]{1,20}:[0-9]{1,30})*)?$');--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_turn_priority_check" CHECK ("agents"."turn_priority" between 1 and 999);
--> statement-breakpoint

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER conversation_claims_set_updated_at BEFORE UPDATE ON conversation_claims
  FOR EACH ROW EXECUTE FUNCTION weir_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE conversation_claims ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE conversation_claims FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY conversation_claims_tenant ON conversation_claims
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Grants. A claim's tenant and conversation never change; the router moves it to another agent
-- and records the last turn, and a hand-off deletes it.
REVOKE ALL ON conversation_claims FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON conversation_claims TO weir_app;--> statement-breakpoint
GRANT UPDATE (agent_id, last_turn_at) ON conversation_claims TO weir_app;--> statement-breakpoint
GRANT UPDATE (inbox_keys, takes_turns, turn_priority) ON agents TO weir_app;--> statement-breakpoint

COMMENT ON TABLE conversation_claims IS
  'D-355: which agent that takes turns answers a conversation; no guest data.';
