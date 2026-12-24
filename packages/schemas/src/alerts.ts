// Personal approval alerts and out-of-office cover (SPEC FR-81, FR-122; D-279 to D-282). Shared by
// the notifier in @weir/db (who hears what), the services in packages/core (preferences, browser
// subscriptions, covers, delivery), the engine's workers and the console's Profile pages, so all
// agree on kinds, defaults, limits, the push service hosts and the words. Pure.
//
// Alerts outside Weir carry only what a person needs to act: the approval's title, the flow, the
// SLA and a link (email, D-281), or a title and a link (browser alerts, D-282). Never the context,
// the agent's reasoning, a comment or anything else from the payload.

import { z } from 'zod';
import { typeIdString } from './event';
import { parseDuration } from './flow-delay';
import { APPROVAL_ALERT_KINDS, type ApprovalAlertKind } from './notification';

// --- Preferences (D-281) ---------------------------------------------------------------------

/** Where an alert can go besides the bell. */
export const ALERT_CHANNELS = ['email', 'push'] as const;
export type AlertChannel = (typeof ALERT_CHANNELS)[number];

export const ALERT_KIND_LABELS: Readonly<Record<ApprovalAlertKind, string>> = {
  approval_needed: 'Approval needed',
  approval_sla_breached: 'Approval past SLA',
  approval_delegated: 'Delegated to you',
};

export const ALERT_KIND_HINTS: Readonly<Record<ApprovalAlertKind, string>> = {
  approval_needed: 'An approval you may decide is waiting.',
  approval_sla_breached: 'An approval is still waiting after its SLA (owners and admins).',
  approval_delegated: 'Someone handed an approval to you.',
};

export interface AlertPreferences {
  email: ApprovalAlertKind[];
  push: ApprovalAlertKind[];
}

/**
 * What a person without saved preferences gets (D-281): no email (opt in per kind), and browser
 * alerts for every kind on each device where they turned them on (turning them on is the opt-in).
 */
export const DEFAULT_ALERT_PREFERENCES: Readonly<AlertPreferences> = {
  email: [],
  push: [...APPROVAL_ALERT_KINDS],
};

/** Known kinds only, in APPROVAL_ALERT_KINDS order, each once. */
export function normaliseAlertKinds(
  values: readonly unknown[] | null | undefined,
): ApprovalAlertKind[] {
  const wanted = new Set(values ?? []);
  return APPROVAL_ALERT_KINDS.filter((kind) => wanted.has(kind));
}

const alertKindsSchema = z
  .array(z.enum(APPROVAL_ALERT_KINDS, { error: 'Choose from the listed alerts.' }))
  .max(APPROVAL_ALERT_KINDS.length * 2)
  .transform((kinds) => normaliseAlertKinds(kinds));

export const alertPreferencesSchema = z.strictObject({
  email: alertKindsSchema,
  push: alertKindsSchema,
});
export type AlertPreferencesInput = z.input<typeof alertPreferencesSchema>;

/** A stored row (or none) as preferences. */
export function readAlertPreferences(
  row: { emailKinds: readonly string[]; pushKinds: readonly string[] } | null | undefined,
): AlertPreferences {
  if (!row)
    return {
      email: [...DEFAULT_ALERT_PREFERENCES.email],
      push: [...DEFAULT_ALERT_PREFERENCES.push],
    };
  return { email: normaliseAlertKinds(row.emailKinds), push: normaliseAlertKinds(row.pushKinds) };
}

// --- Browser alerts: Web Push (D-282) --------------------------------------------------------

export const PUSH_LIMITS = {
  /** Devices one person may turn browser alerts on for, per organisation. */
  devicesMax: 10,
  endpointMax: 2048,
  deviceLabelMax: 100,
  /** Seconds a push service keeps an alert for an offline device. */
  ttlSeconds: 86_400,
} as const;

/** The vault purpose a browser subscription is sealed under. */
export const pushSubscriptionSecretPurpose = (id: string) => `push-subscription:${id}`;

/**
 * Push services of the browsers Weir supports (Chrome, Edge, Firefox, Safari, Opera). Only these
 * hosts are ever called, so a subscription cannot point the engine at another address (SSRF).
 */
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com'];
const PUSH_HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

/** The endpoint as a URL when it is https on a known push service, else null. */
export function parsePushEndpoint(value: string): URL | null {
  if (value.length > PUSH_LIMITS.endpointMax) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  const known =
    PUSH_HOSTS.includes(host) ||
    PUSH_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
  return known ? url : null;
}

export const PUSH_COPY = {
  heading: 'Browser alerts',
  turnOn: 'Turn on browser alerts',
  turnOff: 'Turn off on this device',
  on: 'On for this device',
  off: 'Off for this device',
  unsupported: 'This browser cannot show alerts from Weir.',
  blocked:
    'Alerts are blocked for this site. Allow notifications for Weir in your browser settings, then try again.',
  endpoint: 'This browser’s push service is not supported.',
  keys: 'The browser sent an incomplete subscription. Try again.',
  label: 'Name this device in up to 100 characters.',
  tooMany: `You can turn on browser alerts on up to ${PUSH_LIMITS.devicesMax} devices. Remove one first.`,
  notFound: 'Device not found.',
  turnedOn: 'Browser alerts on',
  turnedOff: 'Browser alerts off for this device',
  removed: 'Device removed',
  unavailable: 'Browser alerts are not set up for this Weir installation.',
  unreachable: 'The push service could not be reached.',
  refused: (status: number) => `The push service refused the alert (HTTP ${status}).`,
} as const;

const base64url = (length: number) => new RegExp(`^[A-Za-z0-9_-]{${length}}={0,2}$`);

/** What the browser's PushSubscription.toJSON() gives, plus a name for the device. */
export const pushSubscriptionInputSchema = z.strictObject({
  endpoint: z
    .string()
    .trim()
    .max(PUSH_LIMITS.endpointMax, PUSH_COPY.endpoint)
    .refine((value) => parsePushEndpoint(value) !== null, PUSH_COPY.endpoint),
  keys: z.strictObject({
    // A P-256 public key (65 bytes) and the 16-byte auth secret, base64url (RFC 8291).
    p256dh: z.string().regex(base64url(87), PUSH_COPY.keys),
    auth: z.string().regex(base64url(22), PUSH_COPY.keys),
  }),
  deviceLabel: z
    .string()
    .trim()
    .min(1, PUSH_COPY.label)
    .max(PUSH_LIMITS.deviceLabelMax, PUSH_COPY.label),
});
export type PushSubscriptionInput = z.input<typeof pushSubscriptionInputSchema>;

/** "Remove" on a listed device (by ID) or "Turn off on this device" (by the browser's endpoint). */
export const removePushDeviceSchema = z.union([
  z.strictObject({ id: typeIdString('psh') }),
  z.strictObject({ endpoint: z.string().trim().min(1).max(PUSH_LIMITS.endpointMax) }),
]);
export type RemovePushDeviceInput = z.input<typeof removePushDeviceSchema>;

/** One device as the Profile page lists it. The endpoint and keys are never shown. */
export interface PushDeviceView {
  id: string;
  deviceLabel: string;
  /** The push service's host, for example `fcm.googleapis.com`. */
  endpointHost: string;
  createdAt: string;
  lastDeliveredAt: string | null;
  lastError: string | null;
}

/** What a push alert carries (D-282): a title and a link inside the console, nothing else. */
export interface PushAlertPayload {
  title: string;
  /** A path on the console's own origin: `/{org}/{ws}/approvals?approval=apr_…`. */
  href: string;
}

/**
 * VAPID keys (RFC 8292) from WEIR_VAPID_PUBLIC_KEY (the 65-byte P-256 public key) and
 * WEIR_VAPID_PRIVATE_KEY (its 32-byte private scalar), both base64url. Null when either is missing
 * or malformed: browser alerts are then hidden and never sent.
 */
export function vapidKeysFromEnv(
  env: Record<string, string | undefined>,
): { publicKey: string; privateKey: string } | null {
  const publicKey = env.WEIR_VAPID_PUBLIC_KEY?.trim().replace(/=+$/, '') ?? '';
  const privateKey = env.WEIR_VAPID_PRIVATE_KEY?.trim().replace(/=+$/, '') ?? '';
  if (!/^[A-Za-z0-9_-]{87}$/.test(publicKey) || !publicKey.startsWith('B')) return null;
  if (!/^[A-Za-z0-9_-]{43}$/.test(privateKey)) return null;
  return { publicKey, privateKey };
}

// --- Out-of-office cover (D-280) -------------------------------------------------------------

export const COVER_LIMITS = {
  /** A cover lasts at most this many days, first and last included. */
  maxDays: 365,
} as const;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const USER_ID = /^usr_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** True for a real calendar day written `YYYY-MM-DD`. */
export function isIsoDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const m = ISO_DAY.exec(value);
  if (!m) return false;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return date.toISOString().slice(0, 10) === value;
}

/** Days from `from` to `to` (both `YYYY-MM-DD`); negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The calendar day `now` falls on in `timeZone`, as `YYYY-MM-DD`. */
export function dayInZone(now: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** `2026-12-12` -> `12 Dec 2026`. */
export function formatDay(day: string): string {
  if (!isIsoDay(day)) return day;
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' }).format(
    new Date(`${day}T00:00:00Z`),
  );
}

export const COVER_COPY = {
  heading: 'Out of office',
  description:
    'While you are away, approvals that would reach you also reach your cover, and your cover may decide them.',
  cannotDecide: 'You do not decide approvals here, so there is nothing to cover.',
  day: 'Enter a date.',
  order: 'The last day must be on or after the first day.',
  past: 'The last day has already passed.',
  tooLong: `A cover can last up to ${COVER_LIMITS.maxDays} days.`,
  self: 'Choose someone other than yourself.',
  chooseCover: 'Choose who covers for you.',
  coverRole: 'Your cover must be an active owner, admin or approver.',
  notFound: 'Cover not found.',
  saved: 'Out of office saved',
  ended: 'Cover ended',
  states: { active: 'Active', upcoming: 'Upcoming', ended: 'Ended' },
  coveringFor: (name: string) => `Covering for ${name}`,
} as const;

export const coverInputSchema = z
  .strictObject({
    coverUserId: z.string().regex(USER_ID, COVER_COPY.chooseCover),
    startsOn: z.string().refine(isIsoDay, COVER_COPY.day),
    endsOn: z.string().refine(isIsoDay, COVER_COPY.day),
  })
  .superRefine((input, ctx) => {
    if (!isIsoDay(input.startsOn) || !isIsoDay(input.endsOn)) return;
    const days = daysBetween(input.startsOn, input.endsOn);
    if (days < 0) ctx.addIssue({ code: 'custom', path: ['endsOn'], message: COVER_COPY.order });
    else if (days + 1 > COVER_LIMITS.maxDays) {
      ctx.addIssue({ code: 'custom', path: ['endsOn'], message: COVER_COPY.tooLong });
    }
  });
export type CoverInput = z.input<typeof coverInputSchema>;

export type CoverState = keyof typeof COVER_COPY.states;

/** Whether a cover from `startsOn` to `endsOn` applies on `today` (all `YYYY-MM-DD`). */
export function coverState(cover: { startsOn: string; endsOn: string }, today: string): CoverState {
  if (today < cover.startsOn) return 'upcoming';
  return today > cover.endsOn ? 'ended' : 'active';
}

/** One cover as Profile and Settings > Members show it (names are the members' own). */
export interface CoverView {
  id: string;
  userId: string;
  userName: string;
  coverUserId: string;
  coverName: string;
  startsOn: string;
  endsOn: string;
  state: CoverState;
}

/** A member someone may choose (a cover or a delegate). */
export interface MemberOption {
  userId: string;
  name: string;
  role: string;
}

// --- Alert delivery (D-281, D-282) -----------------------------------------------------------

/** `notification.email` payload: IDs only; the worker reads the rest when it sends. */
export const notificationEmailJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  userId: typeIdString('usr'),
  kind: z.enum(APPROVAL_ALERT_KINDS),
  approvalId: typeIdString('apr'),
});
export type NotificationEmailJob = z.infer<typeof notificationEmailJobSchema>;

/** `notification.push` payload: one alert for one device; IDs only. */
export const notificationPushJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  workspaceId: typeIdString('ws'),
  userId: typeIdString('usr'),
  kind: z.enum(APPROVAL_ALERT_KINDS),
  approvalId: typeIdString('apr'),
  subscriptionId: typeIdString('psh'),
});
export type NotificationPushJob = z.infer<typeof notificationPushJobSchema>;

/** The alert's heading, as in the bell (D-133, D-279). */
export const ALERT_TITLES: Readonly<Record<ApprovalAlertKind, string>> = {
  approval_needed: 'Approval needed',
  approval_sla_breached: 'Approval past SLA',
  approval_delegated: 'Approval delegated to you',
};

/** Why the person gets the email (D-281). */
export const ALERT_EMAIL_LEADS: Readonly<Record<ApprovalAlertKind, string>> = {
  approval_needed: 'An approval you can decide is waiting.',
  approval_sla_breached: 'An approval is still waiting after its SLA.',
  approval_delegated: 'An approval was delegated to you.',
};

/** A browser alert's title (D-282): the heading and the flow, at most 120 characters. */
export function pushAlertTitle(kind: ApprovalAlertKind, flowName: string): string {
  const title = `${ALERT_TITLES[kind]}: ${flowName.replace(/\s+/g, ' ').trim()}`;
  return title.length > 120 ? `${title.slice(0, 119)}…` : title;
}

/** `2026-12-08T14:05:00Z` in Europe/London -> `14:05 on 8 Dec 2026`. */
export function formatDueAt(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  const day = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(date);
  return `${time} on ${day}`;
}

/** The SLA line of an alert email: `4 hours, due 14:05 on 8 Dec 2026 (Europe/London)`. */
export function slaLine(sla: string, slaDueAt: string, timeZone: string): string {
  return `${slaWords(sla)}, due ${formatDueAt(slaDueAt, timeZone)} (${timeZone})`;
}

/** An SLA in words for an email: `PT15M` -> `15 minutes`, `PT1H30M` -> `1 hour 30 minutes`. */
export function slaWords(sla: string): string {
  const parsed = parseDuration(sla);
  if (!parsed.ok) return sla;
  let rest = Math.floor(parsed.duration.ms / 1000);
  const parts: string[] = [];
  for (const [unit, seconds] of [
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
    ['second', 1],
  ] as const) {
    const amount = Math.floor(rest / seconds);
    rest -= amount * seconds;
    if (amount > 0) parts.push(`${amount} ${unit}${amount === 1 ? '' : 's'}`);
  }
  return parts.slice(0, 2).join(' ');
}
