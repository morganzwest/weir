-- Run flow and For each steps (D-244 to D-249).
--
-- runs gains the parent link of a child run: the calling run (same tenant), the calling step, its
-- attempt and, for For each, the item's index; parent_waits says whether finishing the child wakes
-- the parent. All are set once, by the router, when it inserts the child (INSERT grant), so no
-- UPDATE grant is needed. flow_triggers may hold "Called by a flow" triggers (kind 'flow').
-- steps may hold subflow and foreach steps, and mcp steps (T7.10 added the node type without
-- widening this check).
--
-- Rollback (expand-only), as weir_owner, after deleting or rewriting rows that use them:
--   alter table runs drop constraint runs_parent_check, drop constraint runs_parent_run_fk,
--   drop constraint runs_parent_run_id_check, drop constraint runs_parent_step_id_check,
--   drop column parent_run_id, drop column parent_step_id, drop column parent_attempt,
--   drop column parent_item, drop column parent_waits;
--   restore flow_triggers_kind_check and steps_type_check from 0005 and 0007;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;

ALTER TABLE "flow_triggers" DROP CONSTRAINT "flow_triggers_kind_check";--> statement-breakpoint
ALTER TABLE "steps" DROP CONSTRAINT "steps_type_check";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_run_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_step_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_attempt" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_item" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "parent_waits" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_run_fk" FOREIGN KEY ("parent_run_id","org_id","workspace_id") REFERENCES "public"."runs"("id","org_id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_parent_step_idx" ON "runs" USING btree ("parent_step_id","parent_attempt","parent_item") WHERE "runs"."parent_step_id" is not null;--> statement-breakpoint
CREATE INDEX "runs_parent_run_idx" ON "runs" USING btree ("parent_run_id") WHERE "runs"."parent_run_id" is not null;--> statement-breakpoint
ALTER TABLE "flow_triggers" ADD CONSTRAINT "flow_triggers_kind_check" CHECK ("flow_triggers"."kind" in ('contract', 'event', 'webhook', 'schedule', 'flow'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_run_id_check" CHECK ("parent_run_id" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_step_id_check" CHECK ("parent_step_id" ~ '^stp_[0-7][0-9a-hjkmnp-tv-z]{25}$');--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_check" CHECK (("runs"."parent_run_id" is null and "runs"."parent_step_id" is null and "runs"."parent_attempt" is null and "runs"."parent_item" is null and not "runs"."parent_waits") or ("runs"."parent_run_id" is not null and "runs"."parent_step_id" is not null and "runs"."parent_attempt" >= 1 and ("runs"."parent_item" is null or "runs"."parent_item" >= 0)));--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_type_check" CHECK ("type" in ('trigger', 'record', 'http', 'message', 'code', 'agent', 'knowledge', 'condition', 'delay', 'wait', 'approval', 'emit', 'mcp', 'subflow', 'foreach'));
