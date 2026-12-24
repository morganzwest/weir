ALTER TABLE "agent_turns" ADD COLUMN "cost_unknown" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- D-129: the turn worker records that a model call had no price (its cost is then counted at the
-- price list's ceiling). Set with the rest of the decision, so the worker needs UPDATE on it.
GRANT UPDATE (cost_unknown) ON agent_turns TO conduit_app;
