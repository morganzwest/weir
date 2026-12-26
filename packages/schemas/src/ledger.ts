// Ledger entry types and shapes (SPEC FR-90, §6.5, §6.6, D-09). The union of entry types lives
// here so every package (gateway, engine, core, web) and the ledger itself agree on it.

import { z } from 'zod';

/** SPEC §6.6 entry types, in SPEC order. */
const SPEC_TYPES = [
  'event.received',
  'event.blocked',
  'run.started',
  'run.completed',
  'run.failed',
  'run.rejected',
  'run.cancelled',
  'run.resumed',
  'step.completed',
  'step.retry',
  'step.failed',
  'agent.turn',
  'agent.decision',
  'agent.fallback',
  'agent.created',
  'agent.updated',
  'agent.permissions',
  'agent.paused',
  'agent.activated',
  'agent.deleted',
  'approval.requested',
  'approval.granted',
  'approval.rejected',
  'approval.sla_breached',
  'flow.published',
  'flow.paused',
  'flow.resumed',
  'flow.deleted',
  'contract.published',
  'contract.access',
  'contract.deprecated',
  'contract.reactivated',
  'policy.updated',
  'retention.updated',
  'knowledge.indexed',
  'knowledge.removed',
  'key.created',
  'key.revoked',
  'provider.connected',
  'provider.disconnected',
  'member.invited',
  'member.role',
  'member.removed',
  'sso.updated',
  'ledger.verified',
  'dsar.export',
  'dsar.redaction',
] as const;

/** Types added by D-09 (SPEC §6.6 addendum). */
const D09_TYPES = [
  'ledger.exported',
  'approval.withdrawn',
  'org.updated',
  'workspace.created',
  'webhook.created',
  'webhook.revoked',
  'member.mfa_reset',
  'org.export_requested',
] as const;

/**
 * Types added by later decisions (SPEC §6.6 addenda): D-104 `run.replayed`, D-106
 * `connection.created`.
 */
const LATER_TYPES = [
  'run.replayed',
  'connection.created',
  // D-121: a source added, re-indexed on request, or failing to index.
  'knowledge.added',
  'knowledge.reindexed',
  'knowledge.failed',
  // D-151: one entry per workspace when a nightly retention sweep changed anything.
  'retention.swept',
  // D-159: workspace rename, archive and restore from Settings > Workspaces.
  'workspace.updated',
  'workspace.archived',
  'workspace.restored',
  // D-158: a member added by SSO just-in-time provisioning (and SCIM, T7.4).
  'member.joined',
  // D-165: a webhook's signing secret rotated, and an endpoint disabled or enabled again.
  'webhook.rotated',
  'webhook.disabled',
  'webhook.enabled',
  // T7.10: MCP connections changed or removed, and a connector tool called by an agent.
  'connection.updated',
  'connection.deleted',
  'connector.called',
  // D-218, D-219: HubSpot connections and Teams channels connected, changed or removed.
  'integration.connected',
  'integration.updated',
  'integration.disconnected',
  // D-266: an MCP client authorised for a workspace through OAuth, and that access revoked.
  'mcp_client.authorized',
  'mcp_client.revoked',
  // D-3xx: a person signed in to the Weir CLI for a workspace, and that session ended.
  'cli_session.authorized',
  'cli_session.revoked',
  // D-230: shared voices created, changed (before and after) or deleted.
  'voice.created',
  'voice.updated',
  'voice.deleted',
  // D-287, D-290: agent test cases saved or removed, suite settings changed, a test run finished.
  'agent.test_saved',
  'agent.test_removed',
  'agent.tests_updated',
  'agent.tests_ran',
  // D-279: a pending approval delegated to another member.
  'approval.delegated',
  // D-280: an out-of-office cover set (or changed) and ended, on the primary workspace's chain.
  'member.cover_set',
  'member.cover_ended',
  // D-250: a plug-in knowledge source's sync asked for, and a sync that changed files or failed.
  'knowledge.sync_requested',
  'knowledge.synced',
  // D-284: spend alert rules added, changed (condition, pause, resume) or deleted.
  'spend_alert.created',
  'spend_alert.updated',
  'spend_alert.deleted',
  // D-275..D-278: a conversation or run handed to people, given back, and the hand-off settings.
  'handoff.raised',
  'handoff.returned',
  'handoff.settings_updated',
  // D-307: a decision engine (Jev) set up or turned off for the organisation.
  'decision_engine.enabled',
  'decision_engine.disabled',
  // D-309: Jev's API key added or rotated (never the key or its hint), or its model changed.
  'decision_engine.key_set',
  'decision_engine.updated',
  // D-320: a shadow run finished (IDs, counts, verdict tallies and cost), and a verdict changed.
  'agent.shadow_ran',
  'agent.shadow_verdict_changed',
  // D-322: an agent's draft saved, published (with agent.updated) or discarded (field names only).
  'agent.draft_saved',
  'agent.draft_published',
  'agent.draft_discarded',
  // D-323: a shadow batch started (IDs and counts only).
  'agent.shadow_batch_started',
  // ADR 0006: the backups of this install stopped working, and work again.
  'backup.failed',
  'backup.recovered',
] as const;

/** Every ledger entry type the application may write (SPEC §6.6 plus D-09 and later addenda). */
export const LEDGER_ENTRY_TYPES = [...SPEC_TYPES, ...D09_TYPES, ...LATER_TYPES] as const;

export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

export const ledgerEntryTypeSchema = z.enum(LEDGER_ENTRY_TYPES);

export function isLedgerEntryType(value: unknown): value is LedgerEntryType {
  return ledgerEntryTypeSchema.safeParse(value).success;
}

/**
 * Shape every stored type must have (`noun.verb`, lower case, CONVENTIONS §4). The database
 * enforces the same pattern with a check constraint, so a type can never contain the `|`
 * separator of the §6.5 hash input.
 */
export const LEDGER_TYPE_PATTERN = /^[a-z][a-z_]*(\.[a-z][a-z_]*)+$/;

/** Hex SHA-256 digest (64 lower-case hex characters), as stored in the hash columns. */
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected a SHA-256 hex digest');

/** Who did it (FR-90 `actor {kind, id, label}`). */
export const ledgerActorSchema = z.object({
  kind: z.string().min(1).max(64),
  id: z.string().min(1).max(200),
  label: z.string().min(1).max(200),
});
export type LedgerActor = z.infer<typeof ledgerActorSchema>;

/**
 * What it happened to (FR-90 `subject {kind, id}`). `id` is part of the §6.5 hash input, so it
 * may not contain the `|` separator.
 */
export const ledgerSubjectSchema = z.object({
  kind: z.string().min(1).max(64),
  id: z
    .string()
    .min(1)
    .max(200)
    .refine((id) => !id.includes('|'), 'Subject ID must not contain "|"'),
});
export type LedgerSubject = z.infer<typeof ledgerSubjectSchema>;

/** Payload written by `ledger_redact()` in place of the original payload (FR-95, FR-96). */
export const ledgerRedactionSchema = z.object({
  redacted: z.literal(true),
  reason: z.string(),
  by: ledgerActorSchema,
  at: z.string(),
});
export type LedgerRedaction = z.infer<typeof ledgerRedactionSchema>;

/** A stored ledger entry as services and the API expose it (FR-90). */
export const ledgerEntrySchema = z.object({
  orgId: z.string(),
  workspaceId: z.string(),
  seq: z.number().int().positive(),
  /** ISO 8601 UTC with millisecond precision. */
  ts: z.string(),
  type: z.string().regex(LEDGER_TYPE_PATTERN),
  actor: ledgerActorSchema,
  subject: ledgerSubjectSchema,
  correlationId: z.string().nullable(),
  summary: z.string(),
  payload: z.record(z.string(), z.unknown()),
  payloadHash: sha256HexSchema,
  prevHash: sha256HexSchema,
  hash: sha256HexSchema,
  redacted: z.boolean(),
});
export type LedgerEntry = z.infer<typeof ledgerEntrySchema>;

/** Why an entry failed verification (FR-92, FR-93). */
export const LEDGER_BREAK_REASONS = [
  /** `seq` is not the previous entry's `seq + 1` (a missing or inserted row). */
  'seq_gap',
  /** `prev_hash` is not the previous entry's `hash` (or the genesis hash for entry 1). */
  'prev_hash_mismatch',
  /** The payload no longer matches `payload_hash` (unredacted entries only). */
  'payload_hash_mismatch',
  /** Recomputing the §6.5 formula does not give the stored `hash`. */
  'hash_mismatch',
  /** `ts` carries sub-millisecond precision that the hash cannot cover. */
  'ts_precision',
] as const;
export type LedgerBreakReason = (typeof LEDGER_BREAK_REASONS)[number];

export const ledgerBreakSchema = z.object({
  seq: z.number().int(),
  reasons: z.array(z.enum(LEDGER_BREAK_REASONS)).min(1),
});
export type LedgerBreak = z.infer<typeof ledgerBreakSchema>;

/** Result of verifying a workspace chain (FR-92). Also the `ledger.verified` payload. */
export const ledgerVerificationSchema = z.object({
  ok: z.boolean(),
  /** Entries checked. */
  count: z.number().int().nonnegative(),
  /** Entries that failed at least one check. */
  failures: z.number().int().nonnegative(),
  /** `hash` of the last entry checked, or null for an empty ledger. */
  head: sha256HexSchema.nullable(),
  /** `seq` of the last entry checked, or null for an empty ledger. */
  headSeq: z.number().int().nullable(),
  /** `prev_hash` of the first entry (64 zeros unless the chain was ever truncated), or null. */
  anchor: sha256HexSchema.nullable(),
  /** The first entry that failed, or null when the chain is intact. */
  firstBreak: ledgerBreakSchema.nullable(),
});
export type LedgerVerification = z.infer<typeof ledgerVerificationSchema>;
