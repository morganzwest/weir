-- API key flow scopes (D-342): flows:read, flows:write and flows:publish, for the v1 flow, contract
-- and agent endpoints the SDK and CLI use. Widens the scopes check only; existing keys keep
-- their scopes.
--
-- Rollback, as weir_owner (only once no key holds a flow scope):
--   alter table api_keys drop constraint api_keys_scopes_check;
--   alter table api_keys add constraint api_keys_scopes_check check (cardinality("scopes") >= 1
--     and "scopes" <@ array['events:write', 'contracts:call', 'runs:read', 'runs:write',
--     'approvals:write', 'ledger:read']::text[]);
--   delete from drizzle.__drizzle_migrations where created_at = <this migration's "when">;
ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_scopes_check";--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_scopes_check" CHECK (cardinality("scopes") >= 1 and "scopes" <@ array['events:write', 'contracts:call', 'runs:read', 'runs:write', 'approvals:write', 'ledger:read', 'flows:read', 'flows:write', 'flows:publish']::text[]);