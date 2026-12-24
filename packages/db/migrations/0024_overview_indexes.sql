-- T6.4 Overview (D-146): partial indexes for the guardrail interventions card, the active runs KPI
-- and the one-hour success rate. Index-only DDL on existing tables: no new table, so no RLS change.
CREATE INDEX "events_blocked_ts_idx" ON "events" USING btree ("workspace_id","ts" DESC NULLS LAST) WHERE "events"."status" = 'blocked';--> statement-breakpoint
CREATE INDEX "runs_active_idx" ON "runs" USING btree ("workspace_id","status") WHERE "runs"."status" in ('running', 'waiting');--> statement-breakpoint
CREATE INDEX "runs_workspace_ended_idx" ON "runs" USING btree ("workspace_id","ended_at") WHERE "runs"."ended_at" is not null;