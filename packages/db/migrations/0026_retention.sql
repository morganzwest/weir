CREATE TABLE "retention_state" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"payload_through" timestamp with time zone,
	"transcript_through" timestamp with time zone,
	"ledger_seq" bigint DEFAULT 0 NOT NULL,
	"last_swept_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "retention_state" ADD CONSTRAINT "retention_state_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "retention_state" ADD CONSTRAINT "retention_state_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "retention_state_org_id_idx" ON "retention_state" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "agent_turns_workspace_created_idx" ON "agent_turns" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "approvals_workspace_created_idx" ON "approvals" USING btree ("workspace_id","created_at");--> statement-breakpoint
CREATE INDEX "conversation_messages_workspace_created_idx" ON "conversation_messages" USING btree ("workspace_id","created_at");--> statement-breakpoint

-- T6.3 retention sweep (SPEC FR-96, D-34 as amended by D-151). retention_state holds one row per
-- workspace with the sweep's watermarks; retention_scrub() is the only path that scrubs payloads
-- and transcripts past retention (the rows are immutable or column-guarded for conduit_app, as
-- for dsar_scrub() in 0025); ledger payloads go through ledger_redact() (reason `retention`);
-- retention_workspaces() lists the workspaces the nightly job visits. The three indexes above let
-- the sweep read one day of approvals, turns and messages per workspace.
--
-- Rollback (expand-only), as conduit_owner:
--   drop function retention_workspaces(); drop function retention_scrub(text, text, timestamptz, timestamptz);
--   drop function privacy_scrub_all_jsonb(jsonb); drop policy workspaces_retention_sweep on workspaces;
--   drop table retention_state; drop index agent_turns_workspace_created_idx,
--   approvals_workspace_created_idx, conversation_messages_workspace_created_idx;
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Scrubbed payloads stay scrubbed.

CREATE TRIGGER retention_state_set_updated_at BEFORE UPDATE ON retention_state
  FOR EACH ROW EXECUTE FUNCTION conduit_set_updated_at();--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE retention_state ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE retention_state FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY retention_state_tenant ON retention_state
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- p_value with every string and number, at any depth, replaced by the string "[redacted]". Keys,
-- booleans, nulls and the shape stay, so pages that show a payload still render.
CREATE FUNCTION privacy_scrub_all_jsonb(p_value jsonb) RETURNS jsonb
  LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_out jsonb;
BEGIN
  CASE jsonb_typeof(p_value)
    WHEN 'object' THEN
      SELECT coalesce(jsonb_object_agg(e.key, privacy_scrub_all_jsonb(e.value)), '{}'::jsonb)
        INTO v_out
        FROM jsonb_each(p_value) AS e;
      RETURN v_out;
    WHEN 'array' THEN
      SELECT coalesce(jsonb_agg(privacy_scrub_all_jsonb(a.value) ORDER BY a.ord), '[]'::jsonb)
        INTO v_out
        FROM jsonb_array_elements(p_value) WITH ORDINALITY AS a(value, ord);
      RETURN v_out;
    WHEN 'string', 'number' THEN
      RETURN to_jsonb('[redacted]'::text);
    ELSE
      RETURN p_value;
  END CASE;
END;
$fn$;--> statement-breakpoint

-- The retention sweep lists every workspace (owner only: conduit_app setting the same flag gains
-- nothing, the policy does not apply to it).
CREATE POLICY workspaces_retention_sweep ON workspaces FOR SELECT TO conduit_owner
  USING (current_setting('app.retention_sweep', true) = 'on');--> statement-breakpoint

-- Every workspace as (org_id, workspace_id), for the nightly job; IDs only. Each workspace is
-- then swept in withTenant() for its organisation. Pattern as org_data_key_orgs() (0010).
CREATE FUNCTION retention_workspaces()
  RETURNS TABLE (org_id text, workspace_id text)
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.retention_sweep', 'on', true);
  RETURN QUERY SELECT w.org_id, w.id FROM workspaces w ORDER BY w.org_id, w.id;
  PERFORM set_config('app.retention_sweep', '', true);
END;
$$;--> statement-breakpoint

-- Scrubs one window [p_from, p_to) of workspace p_ws and returns the rows touched per table.
-- p_kind 'payload': event data (by ts), step input, output, logs and agent, approval context and
-- recommendation and the comment (by created_at) lose every string and number; the subject index
-- rows of those events and approvals are deleted. p_kind 'transcript': turn message, reply and
-- reason and message bodies become [redacted], and the `message` of web chat events (meta
-- conversationId) is removed. p_kind 'notifications': notifications created before p_to are
-- deleted (D-29, 90 days); p_from is ignored. SECURITY DEFINER but bound by forced RLS (the
-- caller's withTenant() settings) and refusing a workspace outside the tenant context, as
-- dsar_scrub(). Legal hold is the caller's check (it reads the policy in the same transaction).
CREATE FUNCTION retention_scrub(p_ws text, p_kind text, p_from timestamptz, p_to timestamptz)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_events integer := 0;
  v_steps integer := 0;
  v_approvals integer := 0;
  v_turns integer := 0;
  v_messages integer := 0;
  v_notifications integer := 0;
BEGIN
  IF NOT coalesce(p_ws = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')), false) THEN
    RAISE EXCEPTION 'The workspace is not in the current tenant context.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_kind = 'payload' THEN
    WITH scrubbed AS (
      UPDATE public.events
         SET data = privacy_scrub_all_jsonb(data)
       WHERE workspace_id = p_ws AND ts >= p_from AND ts < p_to
      RETURNING id
    ), dropped AS (
      DELETE FROM public.subject_keys k
       USING scrubbed s
       WHERE k.workspace_id = p_ws AND k.source_kind = 'event' AND k.source_id = s.id
    )
    SELECT count(*) INTO v_events FROM scrubbed;

    UPDATE public.steps
       SET input = privacy_scrub_all_jsonb(input),
           output = privacy_scrub_all_jsonb(output),
           logs = privacy_scrub_all_jsonb(logs),
           agent = privacy_scrub_all_jsonb(agent)
     WHERE workspace_id = p_ws AND created_at >= p_from AND created_at < p_to;
    GET DIAGNOSTICS v_steps = ROW_COUNT;

    PERFORM set_config('conduit.privacy_scrub', 'on', true);
    WITH scrubbed AS (
      UPDATE public.approvals
         SET context = privacy_scrub_all_jsonb(context),
             recommendation = privacy_scrub_all_jsonb(recommendation),
             comment = CASE WHEN comment IS NULL THEN NULL ELSE '[redacted]' END
       WHERE workspace_id = p_ws AND created_at >= p_from AND created_at < p_to
      RETURNING id
    ), dropped AS (
      DELETE FROM public.subject_keys k
       USING scrubbed s
       WHERE k.workspace_id = p_ws AND k.source_kind = 'approval' AND k.source_id = s.id
    )
    SELECT count(*) INTO v_approvals FROM scrubbed;
    PERFORM set_config('conduit.privacy_scrub', 'off', true);

  ELSIF p_kind = 'transcript' THEN
    UPDATE public.agent_turns
       SET message = CASE WHEN message IS NULL THEN NULL ELSE '[redacted]' END,
           reply = CASE WHEN reply IS NULL THEN NULL ELSE '[redacted]' END,
           reason = CASE WHEN reason IS NULL THEN NULL ELSE '[redacted]' END
     WHERE workspace_id = p_ws AND created_at >= p_from AND created_at < p_to;
    GET DIAGNOSTICS v_turns = ROW_COUNT;

    UPDATE public.conversation_messages
       SET body = '[redacted]'
     WHERE workspace_id = p_ws AND created_at >= p_from AND created_at < p_to;
    GET DIAGNOSTICS v_messages = ROW_COUNT;

    -- Inbound guest text lives only in the event (D-124); DSAR's helper removes that one key.
    UPDATE public.events
       SET data = privacy_scrub_jsonb(data, ARRAY['message'], '{}'::text[])
     WHERE workspace_id = p_ws AND ts >= p_from AND ts < p_to
       AND meta ? 'conversationId' AND data ? 'message';
    GET DIAGNOSTICS v_events = ROW_COUNT;

  ELSIF p_kind = 'notifications' THEN
    PERFORM set_config('conduit.privacy_scrub', 'on', true);
    DELETE FROM public.notifications WHERE workspace_id = p_ws AND created_at < p_to;
    GET DIAGNOSTICS v_notifications = ROW_COUNT;
    PERFORM set_config('conduit.privacy_scrub', 'off', true);

  ELSE
    RAISE EXCEPTION 'Unknown retention kind %.', p_kind USING ERRCODE = 'check_violation';
  END IF;

  RETURN jsonb_build_object('events', v_events, 'steps', v_steps, 'approvals', v_approvals,
                            'agentTurns', v_turns, 'messages', v_messages,
                            'notifications', v_notifications);
END;
$$;--> statement-breakpoint

-- Grants. conduit_app keeps the watermarks; only the definer functions scrub.
REVOKE ALL ON retention_state FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON retention_state TO conduit_app;--> statement-breakpoint
GRANT UPDATE (payload_through, transcript_through, ledger_seq, last_swept_at)
  ON retention_state TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_scrub_all_jsonb(jsonb) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION retention_workspaces() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION retention_workspaces() TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION retention_scrub(text, text, timestamptz, timestamptz) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION retention_scrub(text, text, timestamptz, timestamptz) TO conduit_app;
