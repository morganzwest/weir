-- Review finding on 0010: org_data_keys_sweep had no role, so as a permissive policy it was OR'd
-- into every conduit_app query and any app connection that set app.dek_sweep = 'on' could read
-- every organisation's wrapped data keys. Like every other owner-only lookup policy (api_keys_lookup,
-- runs_tenant_lookup, knowledge_sources_tenant_lookup, agent_turns_tenant_lookup, webhooks_lookup)
-- it now applies to conduit_owner only; org_data_key_orgs() is SECURITY DEFINER and runs as the owner.
DROP POLICY org_data_keys_sweep ON org_data_keys;--> statement-breakpoint
CREATE POLICY org_data_keys_sweep ON org_data_keys FOR SELECT TO conduit_owner
  USING (current_setting('app.dek_sweep', true) = 'on');
