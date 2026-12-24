// The approvals inbox (SPEC FR-81, FR-83; prototype main-pages.md §7 and §1.3; D-132, D-135).
// Shared by the inbox queries in packages/core and the console: the tabs, the list limits, the
// request schema, which context values the detail shows and how, what each decision port leads
// to, and when a pending approval is past its SLA. Pure.

import { z } from 'zod';
import { HIDDEN_VALUE } from './approval';

/** FR-81: pending, and everything decided (approved, rejected or withdrawn). */
export const APPROVAL_TABS = ['pending', 'decided'] as const;
export type ApprovalTab = (typeof APPROVAL_TABS)[number];

export const APPROVAL_TAB_LABELS: Readonly<Record<ApprovalTab, string>> = {
  pending: 'Pending',
  decided: 'Decided',
};

/** The prototype's list shows at most 80 items per tab. */
export const APPROVAL_INBOX_MAX = 80;
/** Tab counts stop here; above it the tab reads "10,000+". */
export const APPROVAL_COUNT_CAP = 10_000;
/** The Overview "Needs a person" card lists the four oldest pending approvals. */
export const NEEDS_A_PERSON_MAX = 4;

export const approvalInboxRequestSchema = z.strictObject({
  tab: z.enum(APPROVAL_TABS).default('pending'),
  limit: z.number().int().min(1).max(APPROVAL_INBOX_MAX).default(APPROVAL_INBOX_MAX),
});
export type ApprovalInboxRequest = z.input<typeof approvalInboxRequestSchema>;

export interface ApprovalContextRow {
  label: string;
  value: string;
}

const MAX_CONTEXT_ROWS = 12;
const MAX_VALUE_LENGTH = 300;
const numbers = new Intl.NumberFormat('en-GB');

const clip = (text: string) =>
  text.length <= MAX_VALUE_LENGTH ? text : `${text.slice(0, MAX_VALUE_LENGTH - 1)}…`;

/** A scalar as text for people, or null for empty, nested and hidden values. */
function scalarText(value: unknown): string | null {
  if (typeof value === 'string') {
    const text = value.trim();
    return text === '' || text === HIDDEN_VALUE ? null : clip(text);
  }
  if (typeof value === 'number') return Number.isFinite(value) ? numbers.format(value) : null;
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return null;
}

const plainText = (value: unknown): string | null =>
  typeof value === 'string' || typeof value === 'number' ? scalarText(String(value)) : null;

function amountText(context: Record<string, unknown>): string | null {
  const amount = Number(context.amount);
  if (context.amount === null || context.amount === '' || !Number.isFinite(amount)) return null;
  const currency = typeof context.currency === 'string' && context.currency ? context.currency : '';
  return `${currency || 'GBP'} ${amount.toFixed(2)}`;
}

function budgetText(context: Record<string, unknown>): string | null {
  const budget = Number(context.budget);
  if (!context.budget || !Number.isFinite(budget)) return null;
  return `£${numbers.format(budget)} per month`;
}

/** The prototype's labelled fields, in its order. */
const KNOWN_ROWS: readonly {
  label: string;
  keys: readonly string[];
  text: (context: Record<string, unknown>) => string | null;
}[] = [
  { label: 'Guest', keys: ['guestName'], text: (c) => plainText(c.guestName) },
  { label: 'Reservation', keys: ['reservationId'], text: (c) => plainText(c.reservationId) },
  { label: 'Apartment', keys: ['unit'], text: (c) => plainText(c.unit) },
  { label: 'Requested time', keys: ['requestedTime'], text: (c) => plainText(c.requestedTime) },
  { label: 'Amount', keys: ['amount', 'currency'], text: amountText },
  { label: 'Client', keys: ['clientId'], text: (c) => plainText(c.clientId) },
  { label: 'City', keys: ['city'], text: (c) => plainText(c.city) },
  { label: 'Budget', keys: ['budget'], text: budgetText },
  {
    label: 'Guest said',
    keys: ['reason', 'description'],
    text: (c) => plainText(c.reason) ?? plainText(c.description),
  },
];
const KNOWN_KEYS = new Set(KNOWN_ROWS.flatMap((row) => row.keys));

const ACRONYMS = new Set(['id', 'url', 'api', 'json', 'uri', 'ip', 'sku', 'vat', 'iban', 'utc']);

/** `conversationId` -> `Conversation ID`, `callback_url` -> `Callback URL` (sentence case). */
export function humaniseKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_\-.]+/)
    .filter((word) => word.length > 0);
  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      if (word.length > 1 && word === word.toUpperCase() && /[A-Z]/.test(word)) return word;
      return index === 0 ? lower.charAt(0).toUpperCase() + lower.slice(1) : lower;
    })
    .join(' ');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * What the detail lists from an approval's context (FR-80 trigger data, D-135): the prototype's
 * fields first, then any other top-level text, number or yes/no value under a readable label, at
 * most 12 rows. Nested values and hidden credentials are left out (the run page shows the whole
 * trigger event).
 */
export function approvalContextRows(context: unknown): ApprovalContextRow[] {
  if (!isRecord(context)) return [];
  const rows: ApprovalContextRow[] = [];
  for (const known of KNOWN_ROWS) {
    const value = known.text(context);
    if (value !== null) rows.push({ label: known.label, value });
  }
  for (const [key, raw] of Object.entries(context)) {
    if (rows.length >= MAX_CONTEXT_ROWS) break;
    if (KNOWN_KEYS.has(key)) continue;
    const value = scalarText(raw);
    if (value !== null) rows.push({ label: humaniseKey(key), value });
  }
  return rows.slice(0, MAX_CONTEXT_ROWS);
}

/** Who and where an approval is about (prototype list lines): guest or client, reservation or city. */
export interface ApprovalSubject {
  who: string | null;
  where: string | null;
}

/** The list card's second line (prototype): guest or client, then reservation or city. */
export function approvalListLine(context: unknown): ApprovalSubject {
  if (!isRecord(context)) return { who: null, where: null };
  return {
    who: plainText(context.guestName) ?? plainText(context.clientId),
    where: plainText(context.reservationId) ?? plainText(context.city),
  };
}

export interface ApprovalOutcomes {
  /** The name of the step the `approved` port leads to, or null (the run completes). */
  approved: string | null;
  /** The name of the step the `rejected` port leads to, or null (the run ends as rejected). */
  rejected: string | null;
}

/**
 * "If approved" / "If rejected" (prototype): the step each port of approval node `nodeId` connects
 * to in the run's pinned definition. Reads the snapshot leniently.
 */
export function approvalOutcomes(snapshot: unknown, nodeId: string): ApprovalOutcomes {
  const list = (key: 'nodes' | 'edges'): Record<string, unknown>[] =>
    isRecord(snapshot) && Array.isArray(snapshot[key]) ? snapshot[key].filter(isRecord) : [];
  const nodes = list('nodes');
  const edges = list('edges');
  const target = (port: 'approved' | 'rejected'): string | null => {
    const edge = edges.find((e) => e.from === nodeId && e.port === port);
    const node = edge ? nodes.find((n) => n.id === edge.to) : undefined;
    return typeof node?.name === 'string' ? node.name : null;
  };
  return { approved: target('approved'), rejected: target('rejected') };
}

/**
 * FR-83 "Past SLA": a pending approval whose due time has passed, or that the SLA job marked.
 * Decided and withdrawn approvals are never past SLA.
 */
export function approvalPastSla(
  approval: { status: string; slaDueAt: string; slaBreachedAt: string | null },
  now: number,
): boolean {
  if (approval.status !== 'pending') return false;
  return approval.slaBreachedAt !== null || now >= Date.parse(approval.slaDueAt);
}
