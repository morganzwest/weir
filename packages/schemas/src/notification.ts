// Notifications (SPEC FR-24, FR-83, FR-122, §10 `notifications`; D-29, D-32, D-133, D-279). One row
// per recipient, raised inside the transaction of the thing that happened: approval needed (to
// members who may decide it), run failed, guardrail or gateway block, approval past SLA and an
// approval delegated to one member. Shared by the
// producers (gateway and engine, through @weir/db's notifier), the bell's queries in
// packages/core and the console's bell menu, so all agree on kinds, words, links and limits.
//
// Copy is the prototype's (shell-core §3.7, sim-engine §6). A notification is shown only to members
// of the tenant, so it may name what the ledger may not (an approval title, D-95), but it carries
// no secrets and no message bodies, and the stored body is clipped.

import { z } from 'zod';
import { formatPence } from './agent';
import type { ApprovalRole } from './flow';
import type { SpendAlertKind } from './spend';

export const NOTIFICATION_KINDS = [
  'approval_needed',
  'run_failed',
  'event_blocked',
  'approval_sla_breached',
  // D-219: told to external channels (Teams) only; the bell has no row for it.
  'approval_decided',
  // D-279: an approval delegated to one member (bell, email and browser alerts).
  'approval_delegated',
  // D-284: a spend alert rule reached its amount or budget share.
  'spend_alert',
  // D-275: a conversation or run handed to people (bell to the chosen role, and Teams).
  'handoff_requested',
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const isNotificationKind = (value: unknown): value is NotificationKind =>
  typeof value === 'string' && (NOTIFICATION_KINDS as readonly string[]).includes(value);

export const NOTIFICATION_LIMITS = {
  titleMax: 200,
  bodyMax: 500,
  /** The bell shows this many, newest first (prototype shell §3.7). */
  menuMax: 12,
  /** A repeated block of the same event name and check is coalesced while unread (D-133). */
  dedupeKeyMax: 300,
} as const;

/** Who hears a hand-off in the bell, by the role chosen in the hand-off settings (D-275). */
export const HANDOFF_BELL_ROLES = ['approver', 'builder', 'admin', 'owner'] as const;
export type HandoffBellRole = (typeof HANDOFF_BELL_ROLES)[number];

const BELL_RECIPIENTS: Readonly<Record<HandoffBellRole, readonly string[]>> = {
  approver: ['owner', 'admin', 'approver'],
  builder: ['owner', 'admin', 'builder'],
  admin: ['owner', 'admin'],
  owner: ['owner'],
};

/** Member roles whose bell hears a hand-off when the workspace chose `role`. */
export const handoffBellRecipients = (role: HandoffBellRole): readonly string[] =>
  BELL_RECIPIENTS[role];

/** Member roles that receive each kind (D-29). Approval needed narrows by the node's role. */
const RECIPIENT_ROLES: Readonly<
  Record<
    Exclude<NotificationKind, 'approval_needed' | 'approval_delegated' | 'handoff_requested'>,
    string[]
  >
> = {
  run_failed: ['owner', 'admin', 'builder'],
  event_blocked: ['owner', 'admin'],
  approval_sla_breached: ['owner', 'admin'],
  // D-219: no bell row; external channels (Teams) hear it.
  approval_decided: [],
  // D-284: the roles that may manage spend alerts (`org:update`).
  spend_alert: ['owner', 'admin'],
};

/** D-98: who may decide an approval needing `role`, so who is told it is needed. */
const DECIDERS: Readonly<Record<ApprovalRole, string[]>> = {
  approver: ['owner', 'admin', 'approver'],
  admin: ['owner', 'admin'],
  owner: ['owner'],
};

/**
 * What a producer reports. IDs and names only; `test` notices raise nothing (D-32). Names are the
 * tenant's own (flow, event, step) and `title` is the approval's rendered title.
 */
export type NotificationNotice =
  | {
      kind: 'approval_needed';
      approvalId: string;
      title: string;
      flowName: string;
      role: ApprovalRole;
      test: boolean;
    }
  | {
      kind: 'approval_sla_breached';
      approvalId: string;
      title: string;
      flowName: string;
      test: boolean;
    }
  | { kind: 'run_failed'; runId: string; flowName: string; error: string; test: boolean }
  | {
      kind: 'event_blocked';
      eventId: string;
      eventName: string;
      reason: string;
      /** The check that blocked it (FR-22 name), for coalescing repeats. */
      check: string;
      test: boolean;
    }
  | {
      kind: 'approval_decided';
      approvalId: string;
      title: string;
      flowName: string;
      decision: 'approved' | 'rejected';
      /** The member's name, or null when an API key decided. */
      decidedBy: string | null;
      test: boolean;
    }
  | {
      /** D-279: a pending approval handed to one member, who is told directly. */
      kind: 'approval_delegated';
      approvalId: string;
      title: string;
      flowName: string;
      /** The member it was delegated to (the only recipient, plus their cover, D-280). */
      toUserId: string;
      /** The delegating member's name. */
      byName: string;
      test: boolean;
    }
  | {
      kind: 'spend_alert';
      ruleId: string;
      /** The day (`YYYY-MM-DD`) or month (`YYYY-MM`) the rule fired for, organisation time zone. */
      period: string;
      /** The agent's or workspace's name. */
      scopeName: string;
      ruleKind: SpendAlertKind;
      /** Spend so far in the period, in whole pence. */
      spentPence: number;
      /** The alert's amount, or the agent's daily budget for a budget share. */
      limitPence: number;
      /** The budget share that fires a `budget_percent` rule, else null. */
      percent: number | null;
      test: boolean;
    }
  | {
      kind: 'handoff_requested';
      handoffId: string;
      /** Why (the agent's reason, the failure, the step's reason), clipped. */
      reason: string;
      /** Who handed it off: an agent's or a flow's name, or "Weir". */
      by: string;
      /** The workspace's bell role (D-275). */
      bellRole: HandoffBellRole;
      /** False when the hand-off does not use the Teams point (D-275). */
      external: boolean;
      test: boolean;
    };

/** The roles whose active members receive `notice` (D-29); none for a notice to one member. */
export function notificationRecipientRoles(notice: NotificationNotice): readonly string[] {
  if (notice.kind === 'approval_delegated') return [];
  if (notice.kind === 'approval_needed') return DECIDERS[notice.role];
  if (notice.kind === 'handoff_requested') return handoffBellRecipients(notice.bellRole);
  return RECIPIENT_ROLES[notice.kind];
}

/**
 * Who hears `notice` in Weir (D-29, D-219, D-279): the active members with some roles, named
 * members, or nobody (a kind only external channels such as Teams hear).
 */
export type NotificationAudience =
  | { kind: 'roles'; roles: readonly string[] }
  | { kind: 'members'; userIds: readonly string[] }
  | { kind: 'none' };

export function notificationAudience(notice: NotificationNotice): NotificationAudience {
  if (notice.kind === 'approval_delegated') return { kind: 'members', userIds: [notice.toUserId] };
  const roles = notificationRecipientRoles(notice);
  return roles.length > 0 ? { kind: 'roles', roles } : { kind: 'none' };
}

/**
 * Kinds about an approval someone may decide (D-280, D-281): an away member's cover hears them
 * too, and they may be sent by email and as browser alerts.
 */
export const APPROVAL_ALERT_KINDS = [
  'approval_needed',
  'approval_sla_breached',
  'approval_delegated',
] as const satisfies readonly NotificationKind[];
export type ApprovalAlertKind = (typeof APPROVAL_ALERT_KINDS)[number];

export const isApprovalAlertKind = (value: unknown): value is ApprovalAlertKind =>
  typeof value === 'string' && (APPROVAL_ALERT_KINDS as readonly string[]).includes(value);

/** False when a notice must stay inside Weir (a hand-off that does not use Teams, D-275). */
export const notificationIsExternal = (notice: NotificationNotice): boolean =>
  notice.kind === 'handoff_requested' ? notice.external : true;

/** The query parameter that opens one approval in the inbox (T4.2 reads it, D-133). */
export const APPROVAL_SHEET_PARAM = 'approval';

/**
 * Where a notification leads, relative to `/{org}/{ws}/` (the console adds the prefix, so an
 * organisation slug change never breaks a stored link). Only these shapes are stored or followed.
 */
export const NOTIFICATION_HREF_PATTERN =
  /^(approvals\?approval=apr_|runs\/run_|events\?event=evt_|settings\/billing\?alert=spa_|handoffs\?handoff=hof_)[0-7][0-9a-hjkmnp-tv-z]{25}$/;

export const isNotificationHref = (value: unknown): value is string =>
  typeof value === 'string' && NOTIFICATION_HREF_PATTERN.test(value);

/** What the in-app channel stores for one notice (the same for every recipient). */
export interface NotificationContent {
  kind: NotificationKind;
  title: string;
  body: string;
  href: string;
  /** The approval, run, event or spend alert it is about. */
  subjectId: string;
  /** While a recipient has an unread row with this key, the same notice raises nothing more. */
  dedupeKey: string;
}

/** Whitespace collapsed and clipped to `max` characters with an ellipsis. */
function clipText(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** The prototype's words and link for `notice` (shell-core §3.7, sim-engine §6, D-133). */
export function notificationContent(notice: NotificationNotice): NotificationContent {
  const { titleMax, bodyMax, dedupeKeyMax } = NOTIFICATION_LIMITS;
  const of = (
    title: string,
    body: string,
    href: string,
    subjectId: string,
    dedupeKey: string,
  ): NotificationContent => ({
    kind: notice.kind,
    title: clipText(title, titleMax),
    body: clipText(body, bodyMax),
    href,
    subjectId,
    dedupeKey: dedupeKey.slice(0, dedupeKeyMax),
  });
  switch (notice.kind) {
    case 'approval_needed':
      return of(
        'Approval needed',
        `${notice.title} · ${notice.flowName}`,
        `approvals?${APPROVAL_SHEET_PARAM}=${notice.approvalId}`,
        notice.approvalId,
        `approval_needed:${notice.approvalId}`,
      );
    case 'approval_sla_breached':
      return of(
        'Approval past SLA',
        `${notice.title} · ${notice.flowName}`,
        `approvals?${APPROVAL_SHEET_PARAM}=${notice.approvalId}`,
        notice.approvalId,
        `approval_sla_breached:${notice.approvalId}`,
      );
    case 'run_failed':
      return of(
        `Run failed: ${notice.flowName}`,
        notice.error || 'The run failed.',
        `runs/${notice.runId}`,
        notice.runId,
        `run_failed:${notice.runId}`,
      );
    case 'event_blocked':
      return of(
        'Guardrail blocked an event',
        `${notice.eventName}: ${notice.reason}`,
        `events?event=${notice.eventId}`,
        notice.eventId,
        `event_blocked:${notice.check}:${notice.eventName}`,
      );
    case 'approval_decided':
      return of(
        `${notice.decision === 'approved' ? 'Approved' : 'Rejected'}: ${notice.title}`,
        `${notice.flowName} · ${notice.decidedBy ? `by ${notice.decidedBy}` : 'by an API key'}`,
        `approvals?${APPROVAL_SHEET_PARAM}=${notice.approvalId}`,
        notice.approvalId,
        `approval_decided:${notice.approvalId}`,
      );
    case 'approval_delegated':
      return of(
        'Approval delegated to you',
        `${notice.title} · ${notice.flowName} · from ${notice.byName}`,
        `approvals?${APPROVAL_SHEET_PARAM}=${notice.approvalId}`,
        notice.approvalId,
        `approval_delegated:${notice.approvalId}`,
      );
    case 'spend_alert':
      return of(
        `Spend alert: ${notice.scopeName}`,
        spendAlertBody(notice),
        `settings/billing?alert=${notice.ruleId}`,
        notice.ruleId,
        `spend_alert:${notice.ruleId}:${notice.period}`,
      );
    case 'handoff_requested':
      return of(
        'Hand-off needed',
        `${notice.reason} · ${notice.by}`,
        `handoffs?handoff=${notice.handoffId}`,
        notice.handoffId,
        `handoff_requested:${notice.handoffId}`,
      );
  }
}

/** "Spend today reached £52.10. The alert is set at £50.00 a day." (D-284) */
function spendAlertBody(notice: Extract<NotificationNotice, { kind: 'spend_alert' }>): string {
  const spent = formatPence(notice.spentPence);
  const limit = formatPence(notice.limitPence);
  switch (notice.ruleKind) {
    case 'daily':
      return `Spend today reached ${spent}. The alert is set at ${limit} a day.`;
    case 'monthly':
      return `Spend this month reached ${spent}. The alert is set at ${limit} a month.`;
    case 'budget_percent': {
      const share =
        notice.limitPence > 0 ? Math.floor((notice.spentPence * 100) / notice.limitPence) : 0;
      return `Spend today reached ${spent}, ${share}% of the ${limit} daily budget. The alert is set at ${notice.percent ?? 0}%.`;
    }
  }
}

/** One notification as the bell shows it (the signed-in member's own rows only). */
export const notificationItemSchema = z.object({
  id: z.string(),
  kind: z.enum(NOTIFICATION_KINDS),
  title: z.string(),
  body: z.string(),
  href: z.string(),
  createdAt: z.string(),
  readAt: z.string().nullable(),
});
export type NotificationItem = z.infer<typeof notificationItemSchema>;

/** What the bell loads: the newest items of the workspace and the unread count. */
export interface NotificationMenu {
  items: NotificationItem[];
  unread: number;
}

/** Input of "mark read" (one notification). */
export const markNotificationReadSchema = z.strictObject({
  id: z.string().regex(/^ntf_[0-7][0-9a-hjkmnp-tv-z]{25}$/),
});

/** User-facing copy of the bell (prototype shell §3.7). */
export const NOTIFICATION_COPY = {
  heading: 'Notifications',
  markAllRead: 'Mark all read',
  allRead: 'All notifications read',
  empty: 'You’re all caught up.',
  label: (unread: number) => (unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'),
  loadFailed: 'Notifications could not be loaded. Try again.',
  markFailed: 'Notifications could not be marked as read. Try again.',
} as const;

/** "just now", "{s}s ago", "{m}m ago", "{h}h ago", "{d}d ago" (prototype shell §3.7). */
export function notificationAge(createdAt: string, now: Date): string {
  const seconds = Math.max(0, Math.floor((now.getTime() - Date.parse(createdAt)) / 1000));
  if (!Number.isFinite(seconds) || seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}
