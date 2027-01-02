-- Data subject redaction and retention reach hand-offs and error text (SPEC FR-95, FR-96).
--
-- 1. dsar_scrub() takes the subject's hand-offs (p_handoffs, last and empty by default, so the
--    nine-argument call of the release before this one still works): their reason and summary
--    become [redacted], and so do the notifications about them. The rows stay.
-- 2. retention_scrub() learns two kinds. 'handoffs' clears the reason and summary of hand-offs
--    created in the window, open or given back. 'errors' clears the error text of runs that ended
--    in the window and of their steps. The other kinds are unchanged.
-- 3. retention_state.error_through is the sweep's own watermark for 'errors'. It starts empty: the
--    payload watermark has already passed the older runs, whose errors were never cleared.
--
-- This migration clears nothing itself. The first sweep after the update does, in workspaces that
-- are not on legal hold: hand-offs older than the transcript days, and errors of runs that ended
-- before the payload days.
--
-- Rollback (expand-only), as weir_owner: drop function dsar_scrub(text, text[], text[], text[],
--   text[], text[], text[], text[], text[], text[]); re-run dsar_scrub() of 0077 with the REVOKE
--   and GRANT of 0025, and retention_scrub() of 0077; alter table retention_state drop column
--   error_through; delete from drizzle.__drizzle_migrations where created_at = <this migration's
--   "when">. Cleared text stays cleared.

ALTER TABLE "retention_state" ADD COLUMN "error_through" timestamp with time zone;--> statement-breakpoint
GRANT UPDATE (error_through) ON retention_state TO weir_app;--> statement-breakpoint

-- As 0077, and the subject's hand-offs. Dropped first: a second signature with a default would
-- leave two functions of this name.
DROP FUNCTION dsar_scrub(text, text[], text[], text[], text[], text[], text[], text[], text[]);--> statement-breakpoint
CREATE FUNCTION dsar_scrub(p_ws text, p_events text[], p_runs text[], p_steps text[],
                           p_turns text[], p_messages text[], p_approvals text[],
                           p_keys text[], p_terms text[],
                           p_handoffs text[] DEFAULT '{}'::text[])
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_events integer;
  v_runs integer;
  v_steps integer;
  v_turns integer;
  v_messages integer;
  v_approvals integer;
  v_handoffs integer;
  v_notifications integer;
  v_events_ids text[] := coalesce(p_events, '{}'::text[]);
  v_approval_ids text[] := coalesce(p_approvals, '{}'::text[]);
  v_handoff_ids text[] := coalesce(p_handoffs, '{}'::text[]);
BEGIN
  IF NOT coalesce(p_ws = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')), false) THEN
    RAISE EXCEPTION 'The workspace is not in the current tenant context.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(cardinality(p_keys), 0) = 0 THEN
    RAISE EXCEPTION 'Scrub keys are required.' USING ERRCODE = 'check_violation';
  END IF;

  UPDATE public.events
     SET data = privacy_scrub_jsonb(data, p_keys, p_terms),
         checks = privacy_scrub_jsonb(checks, '{}'::text[], p_terms),
         reason = privacy_scrub_text(reason, p_terms)
   WHERE workspace_id = p_ws AND id = ANY (v_events_ids);
  GET DIAGNOSTICS v_events = ROW_COUNT;

  UPDATE public.runs
     SET wait_for = privacy_scrub_jsonb(wait_for, p_keys, p_terms),
         error = privacy_scrub_text(error, p_terms)
   WHERE workspace_id = p_ws AND id = ANY (coalesce(p_runs, '{}'::text[]));
  GET DIAGNOSTICS v_runs = ROW_COUNT;

  UPDATE public.steps
     SET input = privacy_scrub_jsonb(input, p_keys, p_terms),
         output = privacy_scrub_jsonb(output, p_keys, p_terms),
         logs = privacy_scrub_jsonb(logs, p_keys, p_terms),
         agent = privacy_scrub_jsonb(agent, p_keys, p_terms),
         error = privacy_scrub_text(error, p_terms)
   WHERE workspace_id = p_ws AND id = ANY (coalesce(p_steps, '{}'::text[]));
  GET DIAGNOSTICS v_steps = ROW_COUNT;

  UPDATE public.agent_turns
     SET message = CASE WHEN message IS NULL THEN NULL ELSE '[redacted]' END,
         reply = CASE WHEN reply IS NULL THEN NULL ELSE '[redacted]' END,
         reason = CASE WHEN reason IS NULL THEN NULL ELSE '[redacted]' END,
         tool_progress = privacy_scrub_jsonb(tool_progress, ARRAY['text', 'result', 'reason'],
                                             '{}'::text[])
   WHERE workspace_id = p_ws AND id = ANY (coalesce(p_turns, '{}'::text[]));
  GET DIAGNOSTICS v_turns = ROW_COUNT;

  UPDATE public.conversation_messages
     SET body = '[redacted]'
   WHERE workspace_id = p_ws AND id = ANY (coalesce(p_messages, '{}'::text[]));
  GET DIAGNOSTICS v_messages = ROW_COUNT;

  UPDATE public.conversation_handoffs
     SET reason = '[redacted]',
         summary = CASE WHEN summary = '' THEN '' ELSE '[redacted]' END
   WHERE workspace_id = p_ws AND id = ANY (v_handoff_ids);
  GET DIAGNOSTICS v_handoffs = ROW_COUNT;

  PERFORM set_config('conduit.privacy_scrub', 'on', true);
  UPDATE public.approvals
     SET context = privacy_scrub_jsonb(context, p_keys, p_terms),
         recommendation = privacy_scrub_jsonb(recommendation, p_keys, p_terms),
         title = privacy_scrub_text(title, p_terms),
         comment = CASE WHEN comment IS NULL THEN NULL ELSE '[redacted]' END
   WHERE workspace_id = p_ws AND id = ANY (v_approval_ids);
  GET DIAGNOSTICS v_approvals = ROW_COUNT;

  UPDATE public.notifications
     SET title = privacy_scrub_text(title, p_terms),
         body = '[redacted]'
   WHERE workspace_id = p_ws
     AND subject_id = ANY (v_events_ids || v_approval_ids || v_handoff_ids
                           || coalesce(p_runs, '{}'::text[]));
  GET DIAGNOSTICS v_notifications = ROW_COUNT;
  PERFORM set_config('conduit.privacy_scrub', 'off', true);

  DELETE FROM public.subject_keys
   WHERE workspace_id = p_ws
     AND ((source_kind = 'event' AND source_id = ANY (v_events_ids))
          OR (source_kind = 'approval' AND source_id = ANY (v_approval_ids)));

  RETURN jsonb_build_object('events', v_events, 'runs', v_runs, 'steps', v_steps,
                            'agentTurns', v_turns, 'messages', v_messages,
                            'approvals', v_approvals, 'handoffs', v_handoffs,
                            'notifications', v_notifications);
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION dsar_scrub(text, text[], text[], text[], text[], text[], text[], text[], text[], text[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dsar_scrub(text, text[], text[], text[], text[], text[], text[], text[], text[], text[]) TO weir_app;--> statement-breakpoint

-- As 0077, and the kinds 'errors' and 'handoffs'. It keeps its owner and grants.
CREATE OR REPLACE FUNCTION retention_scrub(p_ws text, p_kind text, p_from timestamptz,
                                           p_to timestamptz)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_events integer := 0;
  v_runs integer := 0;
  v_steps integer := 0;
  v_approvals integer := 0;
  v_turns integer := 0;
  v_messages integer := 0;
  v_handoffs integer := 0;
  v_run_errors integer := 0;
  v_step_errors integer := 0;
  v_notifications integer := 0;
  v_run_ids text[];
  v_conversations text[];
  v_active text[] := ARRAY['queued', 'running', 'waiting'];
BEGIN
  IF NOT coalesce(p_ws = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')), false) THEN
    RAISE EXCEPTION 'The workspace is not in the current tenant context.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  IF p_kind = 'payload' THEN
    -- Runs that ended in the window (runs_workspace_ended_idx).
    SELECT coalesce(array_agg(r.id), '{}'::text[]) INTO v_run_ids
      FROM public.runs r
     WHERE r.workspace_id = p_ws AND r.ended_at >= p_from AND r.ended_at < p_to
       AND r.status <> ALL (v_active);

    UPDATE public.runs
       SET wait_for = privacy_scrub_all_jsonb(wait_for)
     WHERE workspace_id = p_ws AND id = ANY (v_run_ids) AND wait_for IS NOT NULL;
    GET DIAGNOSTICS v_runs = ROW_COUNT;

    UPDATE public.steps
       SET input = privacy_scrub_all_jsonb(input),
           output = privacy_scrub_all_jsonb(output),
           logs = privacy_scrub_all_jsonb(logs),
           agent = privacy_scrub_all_jsonb(agent)
     WHERE workspace_id = p_ws AND run_id = ANY (v_run_ids);
    GET DIAGNOSTICS v_steps = ROW_COUNT;

    WITH candidates AS (
      SELECT e.id FROM public.events e
       WHERE e.workspace_id = p_ws AND e.ts >= p_from AND e.ts < p_to
      UNION
      SELECT r.event_id FROM public.runs r WHERE r.workspace_id = p_ws AND r.id = ANY (v_run_ids)
    ), scrubbed AS (
      UPDATE public.events e
         SET data = privacy_scrub_all_jsonb(e.data)
        FROM candidates c
       WHERE e.id = c.id AND e.workspace_id = p_ws AND e.ts < p_to
         AND e.data IS DISTINCT FROM privacy_scrub_all_jsonb(e.data)
         AND NOT EXISTS (
           SELECT 1 FROM public.runs r
            WHERE r.event_id = e.id
              AND (r.status = ANY (v_active) OR r.ended_at >= p_to))
      RETURNING e.id
    ), dropped AS (
      DELETE FROM public.subject_keys k
       USING scrubbed s
       WHERE k.workspace_id = p_ws AND k.source_kind = 'event' AND k.source_id = s.id
    )
    SELECT count(*) INTO v_events FROM scrubbed;

    PERFORM set_config('conduit.privacy_scrub', 'on', true);
    WITH candidates AS (
      SELECT a.id FROM public.approvals a
       WHERE a.workspace_id = p_ws AND a.decided_at >= p_from AND a.decided_at < p_to
      UNION
      SELECT a.id FROM public.approvals a WHERE a.run_id = ANY (v_run_ids)
    ), scrubbed AS (
      UPDATE public.approvals a
         SET context = privacy_scrub_all_jsonb(a.context),
             recommendation = privacy_scrub_all_jsonb(a.recommendation),
             comment = CASE WHEN a.comment IS NULL THEN NULL ELSE '[redacted]' END
        FROM candidates c, public.runs r
       WHERE a.id = c.id AND a.workspace_id = p_ws AND r.id = a.run_id
         AND a.status <> 'pending' AND a.decided_at < p_to
         AND r.status <> ALL (v_active) AND (r.ended_at IS NULL OR r.ended_at < p_to)
      RETURNING a.id
    ), dropped AS (
      DELETE FROM public.subject_keys k
       USING scrubbed s
       WHERE k.workspace_id = p_ws AND k.source_kind = 'approval' AND k.source_id = s.id
    )
    SELECT count(*) INTO v_approvals FROM scrubbed;
    PERFORM set_config('conduit.privacy_scrub', 'off', true);

  ELSIF p_kind = 'transcript' THEN
    -- Conversations with activity in the window, then those whose activity all ends before p_to
    -- and that nothing is still working on.
    WITH candidates AS (
      SELECT t.conversation_id AS id FROM public.agent_turns t
       WHERE t.workspace_id = p_ws AND t.created_at >= p_from AND t.created_at < p_to
         AND t.conversation_id IS NOT NULL
      UNION
      SELECT m.conversation_id FROM public.conversation_messages m
       WHERE m.workspace_id = p_ws AND m.created_at >= p_from AND m.created_at < p_to
      UNION
      SELECT e.meta ->> 'conversationId' FROM public.events e
       WHERE e.workspace_id = p_ws AND e.ts >= p_from AND e.ts < p_to
         AND e.meta ? 'conversationId'
      UNION
      SELECT e.meta ->> 'conversationId' FROM public.runs r
        JOIN public.events e ON e.id = r.event_id
       WHERE r.workspace_id = p_ws AND r.ended_at >= p_from AND r.ended_at < p_to
         AND e.meta ? 'conversationId'
    )
    SELECT coalesce(array_agg(c.id), '{}'::text[]) INTO v_conversations
      FROM candidates c
     WHERE c.id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.agent_turns t
          WHERE t.workspace_id = p_ws AND t.conversation_id = c.id
            AND (t.created_at >= p_to OR t.status <> 'completed'))
       AND NOT EXISTS (
         SELECT 1 FROM public.conversation_messages m
          WHERE m.workspace_id = p_ws AND m.conversation_id = c.id AND m.created_at >= p_to)
       AND NOT EXISTS (
         SELECT 1 FROM public.events e
          WHERE e.workspace_id = p_ws AND (e.meta ->> 'conversationId') = c.id
            AND e.meta ? 'conversationId' AND e.ts >= p_to)
       AND NOT EXISTS (
         SELECT 1 FROM public.events e
           JOIN public.runs r ON r.event_id = e.id
          WHERE e.workspace_id = p_ws AND (e.meta ->> 'conversationId') = c.id
            AND e.meta ? 'conversationId'
            AND (r.status = ANY (v_active) OR r.ended_at >= p_to));

    UPDATE public.agent_turns
       SET message = CASE WHEN message IS NULL THEN NULL ELSE '[redacted]' END,
           reply = CASE WHEN reply IS NULL THEN NULL ELSE '[redacted]' END,
           reason = CASE WHEN reason IS NULL THEN NULL ELSE '[redacted]' END
     WHERE workspace_id = p_ws
       AND ((conversation_id = ANY (v_conversations))
            OR (conversation_id IS NULL AND created_at >= p_from AND created_at < p_to))
       AND (coalesce(message, '[redacted]') <> '[redacted]'
            OR coalesce(reply, '[redacted]') <> '[redacted]'
            OR coalesce(reason, '[redacted]') <> '[redacted]');
    GET DIAGNOSTICS v_turns = ROW_COUNT;

    -- ADR 0008: tool results an attempt that died left on a turn, by the turn's own day: such a
    -- turn never completes, so the conversation rule above would keep them for good.
    UPDATE public.agent_turns
       SET tool_progress = privacy_scrub_jsonb(tool_progress, ARRAY['text', 'result', 'reason'],
                                               '{}'::text[])
     WHERE workspace_id = p_ws AND created_at >= p_from AND created_at < p_to
       AND tool_progress IS NOT NULL;

    UPDATE public.conversation_messages
       SET body = '[redacted]'
     WHERE workspace_id = p_ws AND conversation_id = ANY (v_conversations)
       AND body <> '[redacted]';
    GET DIAGNOSTICS v_messages = ROW_COUNT;

    -- Inbound guest text lives only in the event (D-124); DSAR's helper removes that one key.
    UPDATE public.events
       SET data = privacy_scrub_jsonb(data, ARRAY['message'], '{}'::text[])
     WHERE workspace_id = p_ws AND meta ? 'conversationId'
       AND (meta ->> 'conversationId') = ANY (v_conversations)
       AND data ? 'message' AND data -> 'message' IS DISTINCT FROM to_jsonb('[redacted]'::text);
    GET DIAGNOSTICS v_events = ROW_COUNT;

  ELSIF p_kind = 'errors' THEN
    -- The same runs as 'payload', by when they ended; an active run keeps its error text.
    SELECT coalesce(array_agg(r.id), '{}'::text[]) INTO v_run_ids
      FROM public.runs r
     WHERE r.workspace_id = p_ws AND r.ended_at >= p_from AND r.ended_at < p_to
       AND r.status <> ALL (v_active);

    UPDATE public.runs
       SET error = '[redacted]'
     WHERE workspace_id = p_ws AND id = ANY (v_run_ids) AND error <> '[redacted]';
    GET DIAGNOSTICS v_run_errors = ROW_COUNT;

    UPDATE public.steps
       SET error = '[redacted]'
     WHERE workspace_id = p_ws AND run_id = ANY (v_run_ids) AND error <> '[redacted]';
    GET DIAGNOSTICS v_step_errors = ROW_COUNT;

  ELSIF p_kind = 'handoffs' THEN
    UPDATE public.conversation_handoffs
       SET reason = '[redacted]',
           summary = CASE WHEN summary = '' THEN '' ELSE '[redacted]' END
     WHERE workspace_id = p_ws AND created_at >= p_from AND created_at < p_to
       AND (reason <> '[redacted]' OR summary NOT IN ('', '[redacted]'));
    GET DIAGNOSTICS v_handoffs = ROW_COUNT;

  ELSIF p_kind = 'notifications' THEN
    PERFORM set_config('conduit.privacy_scrub', 'on', true);
    DELETE FROM public.notifications WHERE workspace_id = p_ws AND created_at < p_to;
    GET DIAGNOSTICS v_notifications = ROW_COUNT;
    PERFORM set_config('conduit.privacy_scrub', 'off', true);

  ELSE
    RAISE EXCEPTION 'Unknown retention kind %.', p_kind USING ERRCODE = 'check_violation';
  END IF;

  RETURN jsonb_build_object('events', v_events, 'runs', v_runs, 'steps', v_steps,
                            'approvals', v_approvals, 'agentTurns', v_turns,
                            'messages', v_messages, 'handoffs', v_handoffs,
                            'errors', v_run_errors + v_step_errors,
                            'notifications', v_notifications);
END;
$$;
