CREATE INDEX "approvals_workspace_decided_idx" ON "approvals" USING btree ("workspace_id","decided_at") WHERE "approvals"."decided_at" is not null;--> statement-breakpoint

-- Phase 5+6 review of T6.2 and T6.3 (SPEC FR-95, FR-96, D-148, D-151 as amended by D-156).
--
-- 1. retention_scrub() sweeps rows when they stop changing instead of when they were created:
--    a run's steps, wait_for and trigger event once the run has ended (never while it is queued,
--    running or waiting); an approval once it is decided and its run has ended (never pending);
--    a conversation's turns, messages and chat events once its last activity is past the window
--    and none of its runs or turns is still active. The windows stay [p_from, p_to) of the same
--    watermarks, so data written after its creation day (a parked step's output, a decision
--    comment) is scrubbed in the window its row settles in.
-- 2. The approvals guard lets the comment become [redacted] only inside the owner's definer
--    functions (current_user = conduit_owner), not for any session that sets the flag.
-- 3. privacy_mentions(), privacy_scrub_text() and privacy_scrub_jsonb() match whole words only
--    and replace only the matched term ('Ann' no longer wipes 'channel' or 'Annual').
-- 4. approvals_workspace_decided_idx (above) reads one day of decided approvals.
--
-- Rollback (expand-only), as conduit_owner: re-run the CREATE OR REPLACE FUNCTION statements of
-- 0025 (privacy_mentions, privacy_scrub_text, privacy_scrub_jsonb, conduit_approvals_guard) and
-- 0026 (retention_scrub); drop function privacy_term_pattern(text); drop index
-- approvals_workspace_decided_idx; delete from drizzle.__drizzle_migrations where created_at =
-- <this migration's "when">. Scrubbed payloads stay scrubbed.

-- The case-insensitive regular expression for one term as a whole word: the term (regex
-- metacharacters escaped) not preceded or followed by a letter, digit or underscore.
CREATE FUNCTION privacy_term_pattern(p_term text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog
AS $fn$
  SELECT '(?<![[:alnum:]_])'
         || regexp_replace(p_term, '([.*+?^${}()|\[\]\\])', '\\\1', 'g')
         || '(?![[:alnum:]_])'
$fn$;--> statement-breakpoint

-- True when p_text contains any of p_terms (3 characters or more) as a whole word, ignoring case.
CREATE OR REPLACE FUNCTION privacy_mentions(p_text text, p_terms text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public
AS $fn$
  SELECT p_text IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(coalesce(p_terms, '{}'::text[])) AS t(term)
     WHERE length(t.term) >= 3 AND p_text ~* privacy_term_pattern(t.term))
$fn$;--> statement-breakpoint

-- p_text with every whole-word occurrence of p_terms (3 characters or more, any case) replaced
-- by [redacted]; the rest of the text stays.
CREATE OR REPLACE FUNCTION privacy_scrub_text(p_text text, p_terms text[]) RETURNS text
  LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_text text := p_text;
  v_term text;
BEGIN
  IF v_text IS NULL THEN
    RETURN NULL;
  END IF;
  FOREACH v_term IN ARRAY coalesce(p_terms, '{}'::text[]) LOOP
    CONTINUE WHEN v_term IS NULL OR length(v_term) < 3;
    v_text := regexp_replace(v_text, privacy_term_pattern(v_term), '[redacted]', 'gi');
  END LOOP;
  RETURN v_text;
END;
$fn$;--> statement-breakpoint

-- p_value with, at any depth, the value of every key in p_keys replaced by the string
-- "[redacted]" and, in every other string, each whole-word mention of p_terms replaced by
-- [redacted]. Nulls stay null; the shape is otherwise kept.
CREATE OR REPLACE FUNCTION privacy_scrub_jsonb(p_value jsonb, p_keys text[], p_terms text[])
  RETURNS jsonb
  LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_out jsonb;
BEGIN
  CASE jsonb_typeof(p_value)
    WHEN 'object' THEN
      SELECT coalesce(jsonb_object_agg(e.key,
               CASE WHEN e.key = ANY (coalesce(p_keys, '{}'::text[]))
                         AND jsonb_typeof(e.value) <> 'null'
                    THEN to_jsonb('[redacted]'::text)
                    ELSE privacy_scrub_jsonb(e.value, p_keys, p_terms) END), '{}'::jsonb)
        INTO v_out
        FROM jsonb_each(p_value) AS e;
      RETURN v_out;
    WHEN 'array' THEN
      SELECT coalesce(jsonb_agg(privacy_scrub_jsonb(a.value, p_keys, p_terms) ORDER BY a.ord),
                      '[]'::jsonb)
        INTO v_out
        FROM jsonb_array_elements(p_value) WITH ORDINALITY AS a(value, ord);
      RETURN v_out;
    WHEN 'string' THEN
      RETURN to_jsonb(privacy_scrub_text(p_value #>> '{}', p_terms));
    ELSE
      RETURN p_value;
  END CASE;
END;
$fn$;--> statement-breakpoint

-- A decided approval's comment may change once more, to [redacted], only inside the owner's
-- definer functions (dsar_scrub(), retention_scrub()): conduit.privacy_scrub alone is a setting
-- any session can set, current_user = conduit_owner is not.
CREATE OR REPLACE FUNCTION conduit_approvals_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF OLD.status <> 'pending' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR (NEW.comment IS DISTINCT FROM OLD.comment
           AND NOT (NEW.comment = '[redacted]'
                    AND current_user = 'conduit_owner'
                    AND current_setting('conduit.privacy_scrub', true) = 'on'))
       OR NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at) THEN
    RAISE EXCEPTION 'approval % was already decided', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.sla_breached_at IS NOT NULL AND NEW.sla_breached_at IS DISTINCT FROM OLD.sla_breached_at THEN
    RAISE EXCEPTION 'approval % is already past SLA', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint

-- Scrubs the rows of workspace p_ws that settled in [p_from, p_to) and returns the rows touched
-- per table (D-151 as amended by D-156).
-- p_kind 'payload': runs that ended in the window lose every string and number of wait_for and
-- of their steps' input, output, logs and agent; their approvals (decided, run ended) lose
-- context and recommendation and the comment becomes [redacted]; events lose data once their
-- time and the end of every run they started are in or before the window (an event that started
-- a queued, running or waiting run is kept: the run reads it as `trigger`). Events and approvals
-- whose time is in the window but whose run is still active are picked up again in the window
-- their run ends in. The subject index rows of scrubbed events and approvals are deleted.
-- p_kind 'transcript': conversations whose last turn, message or chat event is in the window and
-- that have no queued or running turn and no active run lose turn message, reply and reason,
-- message bodies and the `message` of their chat events; turns outside a conversation are swept
-- by created_at. p_kind 'notifications': notifications created before p_to are deleted (D-29).
-- SECURITY DEFINER but bound by forced RLS (the caller's withTenant() settings) and refusing a
-- workspace outside the tenant context. Legal hold is the caller's check.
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
                            'messages', v_messages, 'notifications', v_notifications);
END;
$$;--> statement-breakpoint

REVOKE ALL ON FUNCTION privacy_term_pattern(text) FROM PUBLIC;
