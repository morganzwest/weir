import { describe, expect, it } from 'vitest';
import {
  isLedgerEntryType,
  LEDGER_ENTRY_TYPES,
  LEDGER_TYPE_PATTERN,
  ledgerActorSchema,
  ledgerSubjectSchema,
} from './ledger';

describe('ledger entry types', () => {
  it('lists the 47 SPEC §6.6 types, the 8 D-09 types and the later addenda once each', () => {
    // Later addenda: D-104 run.replayed, D-106 connection.created, D-121 knowledge.added,
    // knowledge.reindexed and knowledge.failed, D-151 retention.swept, D-159 workspace.updated,
    // workspace.archived and workspace.restored, D-158 member.joined, D-165 webhook.rotated,
    // webhook.disabled and webhook.enabled, T7.10 connection.updated, connection.deleted and
    // connector.called, D-218 and D-219 integration.connected, integration.updated and
    // integration.disconnected, D-266 mcp_client.authorized and mcp_client.revoked, D-345
    // cli_session.authorized and cli_session.revoked, D-230
    // voice.created, voice.updated and voice.deleted, D-287 and D-290 agent.test_saved,
    // agent.test_removed, agent.tests_updated and agent.tests_ran, D-279 approval.delegated,
    // D-280 member.cover_set and member.cover_ended, D-250 knowledge.sync_requested and
    // knowledge.synced, D-284 spend_alert.created, spend_alert.updated and spend_alert.deleted,
    // D-275 and D-276 handoff.raised, handoff.returned and handoff.settings_updated, D-307
    // decision_engine.enabled and decision_engine.disabled, D-309 decision_engine.key_set and
    // decision_engine.updated, D-320 agent.shadow_ran and agent.shadow_verdict_changed, D-322
    // agent.draft_saved, agent.draft_published and agent.draft_discarded, D-323
    // agent.shadow_batch_started, ADR 0006 backup.failed and backup.recovered.
    expect(LEDGER_ENTRY_TYPES).toHaveLength(108);
    expect(new Set(LEDGER_ENTRY_TYPES).size).toBe(LEDGER_ENTRY_TYPES.length);
    for (const type of [
      'decision_engine.key_set',
      'decision_engine.updated',
      'voice.created',
      'voice.updated',
      'voice.deleted',
      'ledger.verified',
      'dsar.redaction',
      'ledger.exported',
      'org.updated',
      'connection.created',
      'knowledge.added',
      'knowledge.reindexed',
      'knowledge.failed',
      'handoff.raised',
      'handoff.returned',
      'handoff.settings_updated',
    ]) {
      expect(isLedgerEntryType(type)).toBe(true);
    }
  });

  it('gives every type the noun.verb shape the database enforces', () => {
    for (const type of LEDGER_ENTRY_TYPES) {
      expect(type).toMatch(LEDGER_TYPE_PATTERN);
    }
  });

  it('rejects unknown types and types that could break the hash input', () => {
    expect(isLedgerEntryType('event.deleted')).toBe(false);
    expect(LEDGER_TYPE_PATTERN.test('event|received')).toBe(false);
    expect(LEDGER_TYPE_PATTERN.test('Event.Received')).toBe(false);
    expect(LEDGER_TYPE_PATTERN.test('event')).toBe(false);
  });
});

describe('ledger actor and subject', () => {
  it('accepts a complete actor', () => {
    expect(ledgerActorSchema.parse({ kind: 'human', id: 'usr_1', label: 'Sam' })).toEqual({
      kind: 'human',
      id: 'usr_1',
      label: 'Sam',
    });
  });

  it('rejects an empty actor label', () => {
    expect(ledgerActorSchema.safeParse({ kind: 'human', id: 'usr_1', label: '' }).success).toBe(
      false,
    );
  });

  it('rejects a subject ID containing the hash separator', () => {
    expect(ledgerSubjectSchema.safeParse({ kind: 'event', id: 'evt_1|x' }).success).toBe(false);
    expect(ledgerSubjectSchema.safeParse({ kind: 'event', id: 'evt_1' }).success).toBe(true);
  });
});
