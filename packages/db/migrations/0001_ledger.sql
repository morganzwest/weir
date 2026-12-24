CREATE TABLE "ledger_entries" (
	"org_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"ts" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"actor" jsonb NOT NULL,
	"subject" jsonb NOT NULL,
	"correlation_id" text,
	"summary" text NOT NULL,
	"payload" jsonb NOT NULL,
	"payload_hash" text NOT NULL,
	"prev_hash" text NOT NULL,
	"hash" text NOT NULL,
	"redacted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "ledger_entries_pkey" PRIMARY KEY("workspace_id","seq"),
	CONSTRAINT "ledger_entries_org_id_check" CHECK ("org_id" ~ '^org_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "ledger_entries_workspace_id_check" CHECK ("workspace_id" ~ '^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "ledger_entries_correlation_id_check" CHECK ("correlation_id" ~ '^cor_[0-7][0-9a-hjkmnp-tv-z]{25}$'),
	CONSTRAINT "ledger_entries_seq_check" CHECK ("ledger_entries"."seq" >= 1),
	CONSTRAINT "ledger_entries_ts_check" CHECK ("ledger_entries"."ts" = date_trunc('milliseconds', "ledger_entries"."ts")),
	CONSTRAINT "ledger_entries_type_check" CHECK ("type" ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$'),
	CONSTRAINT "ledger_entries_actor_check" CHECK (jsonb_typeof("ledger_entries"."actor") = 'object' and "ledger_entries"."actor" ?& array['kind', 'id', 'label']),
	CONSTRAINT "ledger_entries_subject_check" CHECK (jsonb_typeof("ledger_entries"."subject"->'id') = 'string' and jsonb_typeof("ledger_entries"."subject"->'kind') = 'string' and strpos("ledger_entries"."subject"->>'id', '|') = 0),
	CONSTRAINT "ledger_entries_summary_check" CHECK (length("ledger_entries"."summary") between 1 and 1000),
	CONSTRAINT "ledger_entries_payload_check" CHECK (jsonb_typeof("ledger_entries"."payload") = 'object'),
	CONSTRAINT "ledger_entries_payload_hash_check" CHECK ("payload_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ledger_entries_prev_hash_check" CHECK ("prev_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ledger_entries_hash_check" CHECK ("hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_org_id_organisations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organisations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_entries_org_id_idx" ON "ledger_entries" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "ledger_entries_correlation_idx" ON "ledger_entries" USING btree ("workspace_id","correlation_id") WHERE "ledger_entries"."correlation_id" is not null;--> statement-breakpoint
CREATE INDEX "ledger_entries_type_idx" ON "ledger_entries" USING btree ("workspace_id","type","seq");--> statement-breakpoint

-- ---------------------------------------------------------------------------------------------
-- Hand-written below this line (BUILD_PLAN §3.2, SPEC FR-90, FR-91, §6.5, SEC-01, D-75).
-- Generated DDL above is unedited.
--
-- Write paths: conduit_app has SELECT only. Rows are inserted only by ledger_append() and
-- payloads replaced only by ledger_redact(); both are SECURITY DEFINER (owned by conduit_owner)
-- and still bound by RLS, because the table forces RLS on its owner too. A guard trigger stops
-- the owner itself from updating, deleting or truncating outside ledger_redact().
--
-- Rollback (expand-only migration; nothing depends on it until T1.5), as conduit_owner:
--   drop function ledger_append(text, text, text, jsonb, jsonb, text, text, jsonb, text);
--   drop function ledger_redact(text, bigint[], text, jsonb);
--   drop table ledger_entries; drop function ledger_entries_guard();
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
-- Dropping the table destroys the audit trail: only roll back before any real entries exist.
-- ---------------------------------------------------------------------------------------------

-- Row level security (BUILD_PLAN §3.1 template). One policy for every command: SELECT for
-- conduit_app, INSERT and UPDATE for the definer functions running as conduit_owner.
ALTER TABLE ledger_entries ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE ledger_entries FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY ledger_entries_tenant ON ledger_entries
  USING (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')))
  WITH CHECK (org_id = current_setting('app.org_id', true)
         AND workspace_id = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')));--> statement-breakpoint

-- FR-91: the application role reads; it never inserts, updates, deletes or truncates.
REVOKE ALL ON ledger_entries FROM PUBLIC;--> statement-breakpoint
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ledger_entries FROM conduit_app;--> statement-breakpoint
GRANT SELECT ON ledger_entries TO conduit_app;--> statement-breakpoint

-- Defence in depth against the owner role (scripts, migrations, a stolen owner password):
-- rows are immutable except for ledger_redact(), which may replace payload and set redacted and
-- nothing else. Disabling this trigger is an explicit, reviewable act in a migration.
CREATE FUNCTION ledger_entries_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF current_setting('conduit.ledger_redact', true) IS DISTINCT FROM 'on' THEN
      RAISE EXCEPTION 'Ledger entries are append-only. Use ledger_redact() to redact a payload (FR-91).'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF (NEW.org_id, NEW.workspace_id, NEW.seq, NEW.ts, NEW.type, NEW.actor, NEW.subject,
        NEW.correlation_id, NEW.summary, NEW.payload_hash, NEW.prev_hash, NEW.hash)
       IS DISTINCT FROM
       (OLD.org_id, OLD.workspace_id, OLD.seq, OLD.ts, OLD.type, OLD.actor, OLD.subject,
        OLD.correlation_id, OLD.summary, OLD.payload_hash, OLD.prev_hash, OLD.hash)
       OR NOT NEW.redacted THEN
      RAISE EXCEPTION 'Redaction may only replace the payload of a ledger entry (FR-95).'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Ledger entries cannot be deleted (FR-91).'
    USING ERRCODE = 'insufficient_privilege';
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION ledger_entries_guard() FROM PUBLIC;--> statement-breakpoint
CREATE TRIGGER ledger_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entries_guard();--> statement-breakpoint
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION ledger_entries_guard();--> statement-breakpoint

-- The only insert path (SPEC §6.5). The caller computes p_payload_hash = sha256_hex(JCS(payload))
-- (@conduit/ledger append()); this function assigns seq and ts under a per-workspace advisory
-- lock, chains prev_hash from the current head and computes hash with pgcrypto:
--   hash = sha256_hex(prev_hash|seq|ts_epoch_ms|type|subject_id|payload_hash)
-- The lock is the two-key form (namespace, hashtext(workspace_id)) so it never collides with
-- other single-key advisory locks on a workspace (D-75). ts is truncated to milliseconds so the
-- hashed epoch-ms value covers it exactly, and never goes backwards within a chain.
CREATE FUNCTION ledger_append(p_org text, p_ws text, p_type text, p_actor jsonb, p_subject jsonb,
  p_corr text, p_summary text, p_payload jsonb, p_payload_hash text)
RETURNS ledger_entries
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_prev_hash text;
  v_prev_seq bigint;
  v_prev_ts timestamptz;
  v_seq bigint;
  v_ts timestamptz;
  v_row public.ledger_entries;
BEGIN
  -- The head read below must see the previous holder's commit, which only a fresh per-statement
  -- snapshot guarantees. Under REPEATABLE READ or SERIALIZABLE two appends would race on seq.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'ledger_append() must run in a READ COMMITTED transaction.'
      USING ERRCODE = 'invalid_transaction_state';
  END IF;
  -- Explicit tenant checks give a clear error; RLS WITH CHECK would also refuse the insert.
  IF p_org IS DISTINCT FROM current_setting('app.org_id', true)
     OR NOT coalesce(p_ws = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')), false) THEN
    RAISE EXCEPTION 'The workspace is not in the current tenant context.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  PERFORM 1 FROM public.workspaces w WHERE w.id = p_ws AND w.org_id = p_org;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The workspace is not in the current tenant context.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF jsonb_typeof(p_subject -> 'id') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'Ledger subject must have a string id.' USING ERRCODE = 'check_violation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('conduit.ledger'), hashtext(p_ws));

  SELECT e.hash, e.seq, e.ts INTO v_prev_hash, v_prev_seq, v_prev_ts
    FROM public.ledger_entries e
   WHERE e.workspace_id = p_ws
   ORDER BY e.seq DESC
   LIMIT 1;
  v_prev_hash := coalesce(v_prev_hash, repeat('0', 64));
  v_seq := coalesce(v_prev_seq, 0) + 1;
  -- greatest() ignores NULL, so the first entry simply takes the clock.
  v_ts := greatest(date_trunc('milliseconds', clock_timestamp()), v_prev_ts);

  INSERT INTO public.ledger_entries (org_id, workspace_id, seq, ts, type, actor, subject,
    correlation_id, summary, payload, payload_hash, prev_hash, hash)
  VALUES (p_org, p_ws, v_seq, v_ts, p_type, p_actor, p_subject, p_corr, p_summary, p_payload,
    p_payload_hash, v_prev_hash,
    encode(public.digest(
      v_prev_hash || '|' || v_seq::text || '|' || (extract(epoch FROM v_ts) * 1000)::bigint::text
        || '|' || p_type || '|' || (p_subject ->> 'id') || '|' || p_payload_hash,
      'sha256'), 'hex'))
  RETURNING * INTO v_row;
  RETURN v_row;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION ledger_append(text, text, text, jsonb, jsonb, text, text, jsonb, text) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_append(text, text, text, jsonb, jsonb, text, text, jsonb, text) TO conduit_app;--> statement-breakpoint

-- The only path that changes a stored entry (FR-91, FR-95, FR-96, D-34). Replaces the payload of
-- the given entries with a redaction record and sets redacted = true. payload_hash, prev_hash and
-- hash are kept, so the chain still verifies through the retained digest. Entries already
-- redacted are left as they are. Returns the number of entries redacted.
-- (Stub for T1.4: DSAR in T6.2 and the retention sweep in T6.3 build on it.)
CREATE FUNCTION ledger_redact(p_ws text, p_seqs bigint[], p_reason text, p_actor jsonb)
RETURNS integer
  LANGUAGE plpgsql
  VOLATILE
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  v_count integer;
BEGIN
  IF NOT coalesce(p_ws = ANY (string_to_array(current_setting('app.workspace_ids', true), ',')), false) THEN
    RAISE EXCEPTION 'The workspace is not in the current tenant context.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_reason IS NULL OR length(btrim(p_reason)) = 0 OR length(p_reason) > 200 THEN
    RAISE EXCEPTION 'A redaction reason of 1 to 200 characters is required.'
      USING ERRCODE = 'check_violation';
  END IF;
  IF jsonb_typeof(p_actor) IS DISTINCT FROM 'object'
     OR jsonb_typeof(p_actor -> 'kind') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_actor -> 'id') IS DISTINCT FROM 'string'
     OR jsonb_typeof(p_actor -> 'label') IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'A redaction actor {kind, id, label} is required.'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM set_config('conduit.ledger_redact', 'on', true);
  UPDATE public.ledger_entries e
     SET payload = jsonb_build_object(
           'redacted', true,
           'reason', p_reason,
           'by', jsonb_build_object('kind', p_actor ->> 'kind', 'id', p_actor ->> 'id',
                                    'label', p_actor ->> 'label'),
           'at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
         redacted = true
   WHERE e.workspace_id = p_ws
     AND e.seq = ANY (p_seqs)
     AND NOT e.redacted;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('conduit.ledger_redact', 'off', true);
  RETURN v_count;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION ledger_redact(text, bigint[], text, jsonb) FROM PUBLIC;--> statement-breakpoint
GRANT EXECUTE ON FUNCTION ledger_redact(text, bigint[], text, jsonb) TO conduit_app;
