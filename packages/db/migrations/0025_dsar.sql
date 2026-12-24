CREATE TABLE "subject_keys" (
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"key_digest" text NOT NULL,
	"source_kind" text NOT NULL,
	"source_id" text NOT NULL,
	"correlation_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subject_keys_pkey" PRIMARY KEY("workspace_id","key_digest","source_kind","source_id"),
	CONSTRAINT "subject_keys_digest_check" CHECK ("subject_keys"."key_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "subject_keys_source_kind_check" CHECK ("subject_keys"."source_kind" in ('event', 'approval'))
);
--> statement-breakpoint
ALTER TABLE "subject_keys" ADD CONSTRAINT "subject_keys_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subject_keys" ADD CONSTRAINT "subject_keys_workspace_fk" FOREIGN KEY ("workspace_id","org_id") REFERENCES "public"."workspaces"("id","org_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "subject_keys_org_id_idx" ON "subject_keys" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "subject_keys_source_idx" ON "subject_keys" USING btree ("workspace_id","source_kind","source_id");--> statement-breakpoint
CREATE INDEX "approvals_correlation_idx" ON "approvals" USING btree ("workspace_id","correlation_id");--> statement-breakpoint
CREATE INDEX "conversation_messages_run_idx" ON "conversation_messages" USING btree ("workspace_id","run_id") WHERE "conversation_messages"."run_id" is not null;--> statement-breakpoint
CREATE INDEX "notifications_subject_idx" ON "notifications" USING btree ("workspace_id","subject_id");--> statement-breakpoint

-- T6.2 DSAR (SPEC FR-95, D-33 as amended by D-148). subject_keys is the subject search index (see
-- packages/db/src/schema/privacy.ts for why it is not GIN on the payloads). The btree indexes
-- above find a subject's approvals, notifications and messages by correlation, subject and run.

-- The digests a value is indexed and searched under: sha256 of `{org}:{value}` lower-cased and
-- trimmed and, for a phone-shaped value, `{org}:{digits}`. Values under 3 characters are ignored.
CREATE FUNCTION subject_key_digests(p_org text, p_value text) RETURNS text[]
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog
AS $fn$
  SELECT coalesce(array_agg(DISTINCT encode(sha256(convert_to(p_org || ':' || v.value, 'UTF8')), 'hex')),
                  '{}'::text[])
    FROM (SELECT lower(regexp_replace(p_value, '^\s+|\s+$', '', 'g')) AS value
          UNION ALL
          SELECT regexp_replace(p_value, '\D', '', 'g')
           WHERE regexp_replace(p_value, '^\s+|\s+$', '', 'g') ~ '^\+?[0-9\s().-]{7,}$'
             AND length(regexp_replace(p_value, '\D', '', 'g')) >= 7) AS v
   WHERE length(v.value) >= 3
$fn$;--> statement-breakpoint

-- Indexes the top-level subject keys (the workspace's PII fields plus reservationId) of a new
-- event's data or approval's context. Runs as the inserting role, inside its tenant context.
CREATE FUNCTION subject_keys_index() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $fn$
DECLARE
  v_doc jsonb;
  v_kind text;
  v_keys text[];
BEGIN
  IF TG_TABLE_NAME = 'events' THEN
    v_doc := NEW.data;
    v_kind := 'event';
  ELSE
    v_doc := NEW.context;
    v_kind := 'approval';
  END IF;
  IF jsonb_typeof(v_doc) IS DISTINCT FROM 'object' THEN
    RETURN NULL;
  END IF;
  SELECT p.pii_fields INTO v_keys FROM public.policies p WHERE p.workspace_id = NEW.workspace_id;
  v_keys := coalesce(v_keys, ARRAY['name', 'guestName', 'email', 'phone']) || ARRAY['reservationId'];
  INSERT INTO public.subject_keys (org_id, workspace_id, key_digest, source_kind, source_id,
                                   correlation_id)
  SELECT DISTINCT NEW.org_id, NEW.workspace_id, d.digest, v_kind, NEW.id, NEW.correlation_id
    FROM jsonb_each(v_doc) AS e(key, value),
         unnest(subject_key_digests(NEW.org_id, e.value #>> '{}')) AS d(digest)
   WHERE e.key = ANY (v_keys)
     AND jsonb_typeof(e.value) IN ('string', 'number')
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$fn$;--> statement-breakpoint

CREATE TRIGGER events_subject_keys AFTER INSERT ON events
  FOR EACH ROW EXECUTE FUNCTION subject_keys_index();--> statement-breakpoint
CREATE TRIGGER approvals_subject_keys AFTER INSERT ON approvals
  FOR EACH ROW EXECUTE FUNCTION subject_keys_index();--> statement-breakpoint

-- Backfill the rows stored before this migration. The tables force RLS on their owner, so FORCE is
-- lifted for the rest of this transaction only (as in 0003).
ALTER TABLE events NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE approvals NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE policies NO FORCE ROW LEVEL SECURITY;--> statement-breakpoint
INSERT INTO subject_keys (org_id, workspace_id, key_digest, source_kind, source_id, correlation_id)
SELECT DISTINCT s.org_id, s.workspace_id, d.digest, s.kind, s.id, s.correlation_id
  FROM (SELECT org_id, workspace_id, 'event' AS kind, id, correlation_id, data AS doc FROM events
        UNION ALL
        SELECT org_id, workspace_id, 'approval', id, correlation_id, context FROM approvals) AS s
  LEFT JOIN policies p ON p.workspace_id = s.workspace_id
  CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(s.doc) = 'object' THEN s.doc ELSE '{}' END)
       AS e(key, value)
  CROSS JOIN LATERAL unnest(subject_key_digests(s.org_id, e.value #>> '{}')) AS d(digest)
 WHERE e.key = ANY (coalesce(p.pii_fields, ARRAY['name', 'guestName', 'email', 'phone'])
                    || ARRAY['reservationId'])
   AND jsonb_typeof(e.value) IN ('string', 'number')
ON CONFLICT DO NOTHING;--> statement-breakpoint
ALTER TABLE events FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE approvals FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE policies FORCE ROW LEVEL SECURITY;--> statement-breakpoint

-- Row level security (BUILD_PLAN §3.1 template), workspace-scoped.
ALTER TABLE subject_keys ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE subject_keys FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY subject_keys_tenant ON subject_keys
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- Notifications are readable only by their recipient (0020). dsar_scrub() (owner) must reach every
-- member's notifications about the subject: this policy lets the owner role, and no other, do so
-- while dsar_scrub() has conduit.privacy_scrub on. conduit_app can set the same setting but the
-- policy does not apply to it.
CREATE POLICY notifications_privacy_scrub ON notifications FOR ALL TO conduit_owner
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ','))
         AND current_setting('conduit.privacy_scrub', true) = 'on')
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ','))
         AND current_setting('conduit.privacy_scrub', true) = 'on');--> statement-breakpoint

-- True when p_text contains any of p_terms (3 characters or more), ignoring case.
CREATE FUNCTION privacy_mentions(p_text text, p_terms text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog
AS $fn$
  SELECT p_text IS NOT NULL AND EXISTS (
    SELECT 1 FROM unnest(coalesce(p_terms, '{}'::text[])) AS t(term)
     WHERE length(t.term) >= 3 AND strpos(lower(p_text), lower(t.term)) > 0)
$fn$;--> statement-breakpoint

-- p_text with every occurrence of p_terms (3 characters or more, any case) replaced by [redacted].
CREATE FUNCTION privacy_scrub_text(p_text text, p_terms text[]) RETURNS text
  LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog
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
    v_text := regexp_replace(v_text,
      regexp_replace(v_term, '([.*+?^${}()|\[\]\\])', '\\\1', 'g'), '[redacted]', 'gi');
  END LOOP;
  RETURN v_text;
END;
$fn$;--> statement-breakpoint

-- p_value with, at any depth, the value of every key in p_keys and every string mentioning one of
-- p_terms replaced by the string "[redacted]". Nulls stay null; the shape is otherwise kept.
CREATE FUNCTION privacy_scrub_jsonb(p_value jsonb, p_keys text[], p_terms text[]) RETURNS jsonb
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
      IF privacy_mentions(p_value #>> '{}', p_terms) THEN
        RETURN to_jsonb('[redacted]'::text);
      END IF;
      RETURN p_value;
    ELSE
      RETURN p_value;
  END CASE;
END;
$fn$;--> statement-breakpoint

-- D-132 follow-up: a decided approval's comment may change once more, to [redacted], and only
-- inside dsar_scrub(). Everything else about a decided approval stays frozen.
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

-- Scrubs one subject's rows (the IDs the DSAR service found) in p_ws and returns how many rows of
-- each table it touched. Events, runs, steps, turns, messages and approvals are immutable or
-- column-guarded for conduit_app, so this is their only redaction path, like ledger_redact() for
-- the ledger (FR-91). SECURITY DEFINER but still bound by forced RLS (the caller's withTenant()
-- settings); refuses a workspace outside the tenant context. JSON columns lose the values of
-- p_keys and every string mentioning p_terms; free-text columns lose the terms; turn and message
-- text, approval comments and notification bodies are replaced whole; the subject's index rows
-- are deleted. Notifications are found here (by the event, run and approval IDs) because members
-- only see their own. Ledger payloads are not touched: ledger_redact().
CREATE FUNCTION dsar_scrub(p_ws text, p_events text[], p_runs text[], p_steps text[],
                           p_turns text[], p_messages text[], p_approvals text[],
                           p_keys text[], p_terms text[])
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
  v_notifications integer;
  v_events_ids text[] := coalesce(p_events, '{}'::text[]);
  v_approval_ids text[] := coalesce(p_approvals, '{}'::text[]);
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
         reason = CASE WHEN reason IS NULL THEN NULL ELSE '[redacted]' END
   WHERE workspace_id = p_ws AND id = ANY (coalesce(p_turns, '{}'::text[]));
  GET DIAGNOSTICS v_turns = ROW_COUNT;

  UPDATE public.conversation_messages
     SET body = '[redacted]'
   WHERE workspace_id = p_ws AND id = ANY (coalesce(p_messages, '{}'::text[]));
  GET DIAGNOSTICS v_messages = ROW_COUNT;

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
     AND subject_id = ANY (v_events_ids || v_approval_ids || coalesce(p_runs, '{}'::text[]));
  GET DIAGNOSTICS v_notifications = ROW_COUNT;
  PERFORM set_config('conduit.privacy_scrub', 'off', true);

  DELETE FROM public.subject_keys
   WHERE workspace_id = p_ws
     AND ((source_kind = 'event' AND source_id = ANY (v_events_ids))
          OR (source_kind = 'approval' AND source_id = ANY (v_approval_ids)));

  RETURN jsonb_build_object('events', v_events, 'runs', v_runs, 'steps', v_steps,
                            'agentTurns', v_turns, 'messages', v_messages,
                            'approvals', v_approvals, 'notifications', v_notifications);
END;
$$;--> statement-breakpoint

-- Grants. conduit_app reads the index and adds to it through the triggers (as the inserting role);
-- only dsar_scrub() (owner) deletes from it.
REVOKE ALL ON subject_keys FROM PUBLIC;--> statement-breakpoint
GRANT SELECT, INSERT ON subject_keys TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_mentions(text, text[]) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_scrub_text(text, text[]) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION privacy_scrub_jsonb(jsonb, text[], text[]) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION subject_keys_index() FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION subject_key_digests(text, text) TO conduit_app;--> statement-breakpoint
REVOKE ALL ON FUNCTION dsar_scrub(text, text[], text[], text[], text[], text[], text[], text[], text[]) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION dsar_scrub(text, text[], text[], text[], text[], text[], text[], text[], text[]) TO conduit_app;
