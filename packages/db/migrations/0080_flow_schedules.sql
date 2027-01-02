-- ADR 0010: schedule triggers run (SPEC §7.3 `schedule.tick`, FR-20).
--
-- 1. flow_triggers.scheduled_through: the schedule's times up to here are dealt with. The
--    scheduler publishes the latest time after it, once, and moves it to that time.
-- 2. schedule_targets(): the flows the every-minute job looks at; IDs only.
--
-- Existing triggers start at the time of this migration, so no time from before it is caught up.
-- Schedule flows that are already published start to run with the release that has this migration.
--
-- Rollback (expand-only), as weir_owner: drop function schedule_targets(); drop policies
--   flow_triggers_schedule_targets on flow_triggers, flows_schedule_targets on flows and
--   workspaces_schedule_targets on workspaces; alter table flow_triggers drop column
--   scheduled_through; delete from drizzle.__drizzle_migrations where created_at = <this
--   migration's "when">. The previous release ignores all of it, and schedules stop again.

ALTER TABLE "flow_triggers" ADD COLUMN "scheduled_through" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line. The generated DDL above is unedited.
-- ---------------------------------------------------------------------------------------------

COMMENT ON COLUMN flow_triggers.scheduled_through IS
  'ADR 0010: times of a schedule trigger up to here are dealt with; unused by the other kinds';--> statement-breakpoint

-- Only the definer function below, as weir_owner, reads across tenants.
CREATE POLICY flow_triggers_schedule_targets ON flow_triggers FOR SELECT TO weir_owner
  USING (current_setting('app.schedule_tick', true) = 'on');--> statement-breakpoint
CREATE POLICY flows_schedule_targets ON flows FOR SELECT TO weir_owner
  USING (current_setting('app.schedule_tick', true) = 'on');--> statement-breakpoint
CREATE POLICY workspaces_schedule_targets ON workspaces FOR SELECT TO weir_owner
  USING (current_setting('app.schedule_tick', true) = 'on');--> statement-breakpoint

-- Every active flow with a published schedule, in a workspace that is not archived, as
-- (org_id, workspace_id, flow_id). Each is then read and published in withTenant().
CREATE FUNCTION schedule_targets()
  RETURNS TABLE (org_id text, workspace_id text, flow_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.schedule_tick', 'on', true);
  RETURN QUERY SELECT t.org_id, t.workspace_id, t.flow_id
    FROM flow_triggers t
    JOIN flows f ON f.id = t.flow_id
    JOIN workspaces w ON w.id = t.workspace_id
    WHERE t.kind = 'schedule' AND f.status = 'active' AND f.deleted_at IS NULL
      AND w.archived_at IS NULL
    ORDER BY t.org_id, t.workspace_id, t.flow_id;
  PERFORM set_config('app.schedule_tick', '', true);
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION schedule_targets() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION schedule_targets() TO weir_app;--> statement-breakpoint
COMMENT ON FUNCTION schedule_targets() IS
  'ADR 0010: active schedule flows for the schedule.tick cron; IDs only.';
