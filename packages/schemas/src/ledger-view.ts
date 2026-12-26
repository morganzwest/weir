// Ledger page view: type groups, search, cursor and the export and verify wire formats (SPEC
// FR-92..94, prototype gov-pages.md §1, D-09, D-76, D-92). Shared by the console (URL search
// params, route handlers) and core (the list, export and verify services). The view lives in the
// URL so a filtered ledger can be shared; parsing is lenient (an invalid value falls back to its
// default), so a hand-edited or outdated link still opens the page.

import { z } from 'zod';
import {
  type LedgerEntry,
  type LedgerEntryType,
  ledgerActorSchema,
  ledgerSubjectSchema,
  ledgerVerificationSchema,
} from './ledger';

/**
 * The Entry type filter: the prototype's groups (`LTYPES`) in its order, completed so every
 * SPEC §6.6 and D-09 type belongs to exactly one group, plus "Integrity" for `ledger.verified`.
 */
export const LEDGER_TYPE_GROUPS = [
  { key: 'events', label: 'Events', types: ['event.received', 'event.blocked'] },
  {
    key: 'runs',
    label: 'Runs and steps',
    types: [
      'run.started',
      'run.completed',
      'run.failed',
      'run.rejected',
      'run.cancelled',
      'run.resumed',
      'run.replayed',
      'step.completed',
      'step.failed',
      'step.retry',
    ],
  },
  {
    key: 'agents',
    label: 'Agents',
    types: [
      'agent.turn',
      'agent.decision',
      'agent.fallback',
      'agent.created',
      'agent.updated',
      'agent.permissions',
      'agent.paused',
      'agent.activated',
      'agent.deleted',
      'connector.called',
      'voice.created',
      'voice.updated',
      'voice.deleted',
      'agent.test_saved',
      'agent.test_removed',
      'agent.tests_updated',
      'agent.tests_ran',
      // D-320: Shadow mode.
      'agent.shadow_ran',
      'agent.shadow_verdict_changed',
      // D-322: drafts. D-323: shadow batches.
      'agent.draft_saved',
      'agent.draft_published',
      'agent.draft_discarded',
      'agent.shadow_batch_started',
    ],
  },
  {
    key: 'people',
    label: 'People',
    types: [
      'approval.requested',
      'approval.granted',
      'approval.rejected',
      'approval.sla_breached',
      'approval.withdrawn',
      'approval.delegated',
      // D-275, D-276: conversations and runs handed to people, and given back.
      'handoff.raised',
      'handoff.returned',
    ],
  },
  {
    key: 'configuration',
    label: 'Configuration',
    types: [
      'flow.published',
      'flow.paused',
      'flow.resumed',
      'flow.deleted',
      'contract.published',
      'contract.access',
      'contract.deprecated',
      'contract.reactivated',
      'policy.updated',
      'handoff.settings_updated',
      'knowledge.added',
      'knowledge.reindexed',
      'knowledge.indexed',
      'knowledge.failed',
      'knowledge.sync_requested',
      'knowledge.synced',
      'knowledge.removed',
      'key.created',
      'key.revoked',
      'provider.connected',
      'provider.disconnected',
      'decision_engine.enabled',
      'decision_engine.disabled',
      'decision_engine.key_set',
      'decision_engine.updated',
      'member.invited',
      'member.joined',
      'member.role',
      'member.removed',
      'member.mfa_reset',
      'member.cover_set',
      'member.cover_ended',
      'sso.updated',
      'org.updated',
      'workspace.created',
      'workspace.updated',
      'workspace.archived',
      'workspace.restored',
      'webhook.created',
      'webhook.revoked',
      'webhook.rotated',
      'webhook.disabled',
      'webhook.enabled',
      'connection.created',
      'connection.updated',
      'connection.deleted',
      'integration.connected',
      'integration.updated',
      'integration.disconnected',
      'mcp_client.authorized',
      'mcp_client.revoked',
      'cli_session.authorized',
      'cli_session.revoked',
      'spend_alert.created',
      'spend_alert.updated',
      'spend_alert.deleted',
      'backup.failed',
      'backup.recovered',
    ],
  },
  {
    key: 'privacy',
    label: 'Privacy',
    types: [
      'dsar.redaction',
      'dsar.export',
      'retention.updated',
      'retention.swept',
      'ledger.exported',
      'org.export_requested',
    ],
  },
  { key: 'integrity', label: 'Integrity', types: ['ledger.verified'] },
] as const satisfies readonly {
  key: string;
  label: string;
  types: readonly LedgerEntryType[];
}[];

export type LedgerTypeGroup = (typeof LEDGER_TYPE_GROUPS)[number]['key'];

const GROUP_KEYS = LEDGER_TYPE_GROUPS.map((group) => group.key) as LedgerTypeGroup[];

const GROUP_BY_TYPE: ReadonlyMap<string, LedgerTypeGroup> = new Map(
  LEDGER_TYPE_GROUPS.flatMap((group) => group.types.map((type) => [type, group.key] as const)),
);

const isTypeGroup = (value: string): value is LedgerTypeGroup =>
  (GROUP_KEYS as string[]).includes(value);

/** The group a type belongs to, or null for a type outside the union. */
export function ledgerTypeGroupOf(type: string): LedgerTypeGroup | null {
  return GROUP_BY_TYPE.get(type) ?? null;
}

/** The types of a group. */
export function ledgerGroupTypes(group: LedgerTypeGroup): readonly LedgerEntryType[] {
  return LEDGER_TYPE_GROUPS.find((g) => g.key === group)?.types ?? [];
}

/** Rows per page (prototype: 50). */
export const LEDGER_PAGE_SIZE = 50;

/** Longest search the list accepts. */
export const LEDGER_SEARCH_MAX_LENGTH = 200;

/**
 * Filtered views count at most this many matches and then show "10,000+": a search scans rows, so
 * an exact count of a large ledger on every keystroke would be expensive. Unfiltered views count
 * exactly from the gapless `seq`.
 */
export const LEDGER_COUNT_CAP = 10_000;

/** Rows read per round trip when exporting. */
export const LEDGER_EXPORT_BATCH_SIZE = 1_000;

/** What the Entries list shows, as URL search params (`q`, `type`, `before`, `after`, `entry`). */
export interface LedgerView {
  /** Case-insensitive search over summary, correlation, subject, hash, actor and `#seq`. */
  q: string;
  type: LedgerTypeGroup | null;
  /** Older page: entries with a lower `seq`, newest first. */
  before: number | null;
  /** Newer page: entries with a higher `seq`. */
  after: number | null;
  /** The entry open in the sheet. */
  entry: number | null;
}

export const DEFAULT_LEDGER_VIEW: LedgerView = Object.freeze({
  q: '',
  type: null,
  before: null,
  after: null,
  entry: null,
});

type ParamSource =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

function readParam(source: ParamSource, name: string): string | null {
  if (typeof source.get === 'function') {
    return (source as { get(name: string): string | null }).get(name);
  }
  const value = (source as Record<string, string | string[] | undefined>)[name];
  if (Array.isArray(value)) return value[0] ?? null;
  return value ?? null;
}

/** A positive safe integer written in decimal digits, or null. */
function positiveInt(text: string | null): number | null {
  if (text === null || !/^[1-9][0-9]{0,15}$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/** The view from URL search params; each invalid value falls back to its default. */
export function parseLedgerView(source: ParamSource): LedgerView {
  const q = (readParam(source, 'q') ?? '').trim().slice(0, LEDGER_SEARCH_MAX_LENGTH).trim();
  const type = readParam(source, 'type') ?? '';
  const before = positiveInt(readParam(source, 'before'));
  const after = before === null ? positiveInt(readParam(source, 'after')) : null;
  return {
    q,
    type: isTypeGroup(type) ? type : null,
    before,
    after,
    entry: positiveInt(readParam(source, 'entry')),
  };
}

/** The non-default parts of a view as URL search params, in a stable order. */
export function ledgerViewToSearchParams(view: LedgerView): URLSearchParams {
  const params = new URLSearchParams();
  if (view.q) params.set('q', view.q);
  if (view.type) params.set('type', view.type);
  if (view.before !== null) params.set('before', String(view.before));
  else if (view.after !== null) params.set('after', String(view.after));
  if (view.entry !== null) params.set('entry', String(view.entry));
  return params;
}

/** True when search or type is set (the "Clear" button shows). */
export function hasLedgerFilters(view: Pick<LedgerView, 'q' | 'type'>): boolean {
  return view.q !== '' || view.type !== null;
}

/** A LIKE pattern matching `text` anywhere, with `%`, `_` and `\` taken literally. */
export function ledgerLikePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** The entry number a search names (`42` or `#42`), or null. */
export function ledgerSearchSeq(q: string): number | null {
  return positiveInt(q.startsWith('#') ? q.slice(1) : q);
}

/** One row of the Entries table (no payload). */
export const ledgerListItemSchema = z.object({
  seq: z.number().int().positive(),
  ts: z.string(),
  type: z.string(),
  actor: ledgerActorSchema,
  subject: ledgerSubjectSchema,
  correlationId: z.string().nullable(),
  summary: z.string(),
  hash: z.string(),
  redacted: z.boolean(),
});
export type LedgerListItem = z.infer<typeof ledgerListItemSchema>;

/** One page of the Entries table. */
export const ledgerPageSchema = z.object({
  entries: z.array(ledgerListItemSchema),
  /** Matching entries; at most LEDGER_COUNT_CAP + 1 when `capped`. */
  total: z.number().int().nonnegative(),
  /** True when `total` stopped at the cap (show "10,000+" and no page numbers). */
  capped: z.boolean(),
  /** 1-based page number, when known. */
  page: z.number().int().positive().nullable(),
  pages: z.number().int().positive().nullable(),
  hasNewer: z.boolean(),
  hasOlder: z.boolean(),
  /** The cursor actually used: null when the request fell back to the newest page. */
  before: z.number().int().positive().nullable(),
  after: z.number().int().positive().nullable(),
});
export type LedgerPage = z.infer<typeof ledgerPageSchema>;

/** Per-entry verification for the entry sheet (FR-93). */
export const ledgerEntryCheckSchema = z.object({
  ok: z.boolean(),
  reasons: z.array(z.string()),
});

/**
 * One JSON Lines record of a ledger export (FR-94, D-92): the fields the §6.5 hash covers plus
 * who, what and the redaction flag, in a fixed order. The payload stays out of the file: it may
 * hold personal data, and `payloadHash` is enough to recompute every entry hash and link offline.
 */
export function ledgerExportLine(entry: LedgerEntry) {
  return {
    seq: entry.seq,
    ts: entry.ts,
    type: entry.type,
    actor: entry.actor,
    subject: entry.subject,
    correlationId: entry.correlationId,
    summary: entry.summary,
    payloadHash: entry.payloadHash,
    prevHash: entry.prevHash,
    hash: entry.hash,
    redacted: entry.redacted,
  };
}

/** Lines of the Verify integrity stream (NDJSON, D-92). */
export const ledgerVerifyMessageSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('progress'),
    checked: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  z.object({
    kind: z.literal('result'),
    result: ledgerVerificationSchema,
    /** `seq` of the `ledger.verified` entry that recorded the result. */
    recordedSeq: z.number().int().positive().nullable(),
    /** When the check finished (ISO 8601 UTC). */
    checkedAt: z.string(),
  }),
  z.object({ kind: z.literal('error'), title: z.string(), detail: z.string() }),
]);
export type LedgerVerifyMessage = z.infer<typeof ledgerVerifyMessageSchema>;
