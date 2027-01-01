-- ADR 0007: a step remembers that a request may have reached the service without a usable answer
-- (a timeout, a cut-off answer, a server error, an interrupted attempt). An answer of 409 to a
-- later attempt with the same idempotency key is then retried instead of failing the step.
-- `maybe_applied_attempt` is the latest such attempt. It counts only from `first_attempt` on, so a
-- manual retry, which sends a new key, starts without it.
--
-- Null for existing steps: a step between two attempts during the update treats a 409 as before.
-- Nothing is backfilled.
--
-- Rollback (expand-only), as weir_owner:
--   alter table steps drop constraint steps_maybe_applied_attempt_check,
--     drop column maybe_applied_attempt;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
ALTER TABLE "steps" ADD COLUMN "maybe_applied_attempt" integer;--> statement-breakpoint
ALTER TABLE "steps" ADD CONSTRAINT "steps_maybe_applied_attempt_check" CHECK ("steps"."maybe_applied_attempt" is null or "steps"."maybe_applied_attempt" between 1 and "steps"."attempt");--> statement-breakpoint
-- The engine writes it; RLS (steps_tenant) already scopes it.
GRANT UPDATE (maybe_applied_attempt) ON steps TO weir_app;
