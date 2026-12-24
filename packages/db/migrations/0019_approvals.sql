CREATE TABLE "approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"run_id" text NOT NULL,
	"step_id" text NOT NULL,
	"flow_id" text NOT NULL,
	"node_id" text NOT NULL,
	"step_name" text NOT NULL,
	"title" text NOT NULL,
	"role" text NOT NULL,
	"approver_group_id" text,
	"sla" text NOT NULL,
	"sla_due_at" timestamp with time zone NOT NULL,
	"sla_breached_at" timestamp with time zone,
	"risk" text NOT NULL,
	"requested_by_agent" text,
	"recommendation" jsonb,
	"context" jsonb NOT NULL,
	"correlation_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approvals_id_check" CHECK ("id" ~ '^apr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_run_id_check" CHECK ("run_id" ~ '^run_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_step_id_check" CHECK ("step_id" ~ '^stp_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_flow_id_check" CHECK ("flow_id" ~ '^flw_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_correlation_id_check" CHECK ("correlation_id" ~ '^cor_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_requested_by_agent_check" CHECK ("requested_by_agent" ~ '^ag_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_decided_by_check" CHECK ("decided_by" ~ '^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "approvals_status_check" CHECK ("status" in ('pending', 'approved', 'rejected', 'withdrawn')),
	CONSTRAINT "approvals_role_check" CHECK ("role" in ('approver', 'admin', 'owner')),
	CONSTRAINT "approvals_risk_check" CHECK ("risk" in ('low', 'medium', 'high')),
	CONSTRAINT "approvals_node_id_check" CHECK ("approvals"."node_id" ~ '^[A-Za-z0-9_-]{1,64}$'),
	CONSTRAINT "approvals_step_name_check" CHECK (length("approvals"."step_name") between 1 and 80),
	CONSTRAINT "approvals_title_check" CHECK (length("approvals"."title") between 1 and 200),
	CONSTRAINT "approvals_group_check" CHECK ("approvals"."approver_group_id" is null or length("approvals"."approver_group_id") between 1 and 200),
	CONSTRAINT "approvals_sla_check" CHECK (length("approvals"."sla") between 2 and 40),
	CONSTRAINT "approvals_context_check" CHECK (jsonb_typeof("approvals"."context") = 'object'),
	CONSTRAINT "approvals_recommendation_check" CHECK ("approvals"."recommendation" is null or jsonb_typeof("approvals"."recommendation") = 'object'),
	CONSTRAINT "approvals_comment_check" CHECK ("approvals"."comment" is null or length("approvals"."comment") <= 2000),
	CONSTRAINT "approvals_decision_check" CHECK (("approvals"."status" = 'pending' and "approvals"."decided_at" is null and "approvals"."decided_by" is null and "approvals"."comment" is null)
        or ("approvals"."status" <> 'pending' and "approvals"."decided_at" is not null)),
	CONSTRAINT "approvals_reject_comment_check" CHECK ("approvals"."status" <> 'rejected' or ("approvals"."comment" is not null and length(btrim("approvals"."comment")) > 0))
);
--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_step_id_steps_id_fk" FOREIGN KEY ("step_id") REFERENCES "public"."steps"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_run_fk" FOREIGN KEY ("run_id","org_id","workspace_id") REFERENCES "public"."runs"("id","org_id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_flow_fk" FOREIGN KEY ("flow_id","workspace_id") REFERENCES "public"."flows"("id","workspace_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approvals_org_id_idx" ON "approvals" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "approvals_workspace_status_idx" ON "approvals" USING btree ("workspace_id","status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "approvals_run_idx" ON "approvals" USING btree ("run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "approvals_step_pending_unique" ON "approvals" USING btree ("step_id") WHERE "approvals"."status" = 'pending';--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (SPEC FR-80..84, §10 `approvals`, SEC-01, D-28, D-98,
-- D-132). The generated DDL above is unedited.
--
-- Rollback (expand-only migration, D-59: the previous release ignores the table and the function;
-- runs parked at approval steps stay `waiting` and can be cancelled), as conduit_owner:
--   drop function approval_tenant(text); drop table approvals;
--   drop function conduit_approvals_guard();
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- and, as conduit_app, delete the SLA jobs:
--   delete from pgboss.job where name = 'approval.sla';
-- Dropping the table loses the approval inbox (ledger entries remain).
-- ---------------------------------------------------------------------------------------------

-- updated_at maintained by the database (as in 0000).
CREATE TRIGGER approvals_set_updated_at BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- FR-82 "first decision wins", enforced below the service too: a decided or withdrawn approval
-- never changes again, and the SLA breach mark is set at most once, while pending.
CREATE FUNCTION conduit_approvals_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status <> 'pending' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.comment IS DISTINCT FROM OLD.comment
       OR NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at) THEN
    RAISE EXCEPTION 'approval % was already decided', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sla_breached_at IS NOT NULL AND NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at THEN
    RAISE EXCEPTION 'approval % is already past SLA', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

CREATE TRIGGER approvals_guard BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION conduit_approvals_guard();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE approvals FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY approvals_tenant ON approvals
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- The `approval.sla` job carries only `{ approvalId }` (SPEC §7.3), so the worker must learn the
-- approval's tenant before it can open withTenant(), as run_tenant() does for runs (0007).
-- approval_tenant() (SECURITY DEFINER, owned by conduit_owner) sets app.approval_lookup for its
-- own duration only, and this policy lets the owner role, and no other, read the one approval
-- with that exact ID. Only the tenant IDs leave the function.
CREATE POLICY approvals_tenant_lookup ON approvals FOR SELECT TO conduit_owner
  USING (id = nullif(current_setting('app.approval_lookup', true), ''));--> statement-breakpoint

CREATE FUNCTION approval_tenant(p_approval_id text)
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_approval_id IS NULL OR p_approval_id !~ '^apr_[0-7][0-9a-hjkmnp-tv-z]{25}$' THEN
    RETURN;
  END IF;
  PERFORM set_config('app.approval_lookup', p_approval_id, true);
  RETURN QUERY
    SELECT a.org_id, a.workspace_id
      FROM approvals a
     WHERE a.id = p_approval_id;
  PERFORM set_config('app.approval_lookup', '', true);
END;
$$;--> statement-breakpoint

-- Grants. Approvals are never deleted (the inbox keeps decided items, FR-81); what was asked
-- (run, step, title, role, SLA, recommendation, context) is fixed once inserted, and only the
-- decision and the SLA breach mark change.
REVOKE ALL ON approvals FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON approvals TO conduit_app;--> statement-breakpoint
GRANT UPDATE (status, decided_by, decided_at, comment, sla_breached_at) ON approvals TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION approval_tenant(text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION approval_tenant(text) TO conduit_app;
