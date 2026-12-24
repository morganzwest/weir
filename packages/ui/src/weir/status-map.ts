/**
 * The single status-to-style map for the console (CONVENTIONS §10.2). Every place that shows a
 * status (runs, steps, events, approvals, contracts, flows, knowledge sources, providers, keys,
 * members) renders it through `StatusBadge`, which reads this map. Status is never conveyed by
 * colour alone: every entry has an icon and a word.
 *
 * Source: docs/prototype-notes/shell-core.md §5.1 (the prototype's `STATUS` table), plus the
 * statuses the prototype rendered ad hoc:
 *   - `deprecated` (contracts): paused style, word "Deprecated".
 *   - `withdrawn` (approvals withdrawn on run cancel, DECISIONS D-28): cancelled style.
 *   - `sla_breached` (approvals past SLA, FR-83): danger, word "Past SLA". The prototype showed it
 *     without an icon; the console always adds one.
 *   - `memoised` (steps replayed from a checkpoint on resume): secondary, word "Memoised".
 */
import {
  Ban,
  Check,
  Circle,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  Clock,
  ClockAlert,
  CornerDownRight,
  History,
  Hourglass,
  KeyRound,
  LoaderCircle,
  type LucideIcon,
  Mail,
  Pause,
  Pencil,
  PlugZap,
  RefreshCw,
  ShieldAlert,
  Unplug,
} from 'lucide-react';

/** Badge tones. Each maps to a `Badge` variant (and so to a Weir token pair). */
export const STATUS_TONES = [
  'info',
  'success',
  'warning',
  'danger',
  'approval',
  'secondary',
  'outline',
] as const;
export type StatusTone = (typeof STATUS_TONES)[number];

export type StatusStyle = {
  /** Badge tone (colour pair). */
  readonly tone: StatusTone;
  /** lucide icon shown before the word. */
  readonly icon: LucideIcon;
  /** The word shown to people: sentence case, British English. */
  readonly label: string;
  /** Spinning icon for in-progress states (stopped under prefers-reduced-motion). */
  readonly spin: boolean;
};

const s = (tone: StatusTone, icon: LucideIcon, label: string, spin = false): StatusStyle => ({
  tone,
  icon,
  label,
  spin,
});

export const STATUS_MAP = {
  // Runs and steps
  running: s('info', LoaderCircle, 'Running', true),
  queued: s('secondary', Clock, 'Queued'),
  waiting: s('warning', Hourglass, 'Waiting'),
  completed: s('success', CircleCheck, 'Completed'),
  failed: s('danger', CircleX, 'Failed'),
  retrying: s('warning', RefreshCw, 'Retrying', true),
  cancelled: s('secondary', Ban, 'Cancelled'),
  skipped: s('secondary', CornerDownRight, 'Skipped'),
  memoised: s('secondary', History, 'Memoised'),
  // Events
  accepted: s('success', Check, 'Accepted'),
  blocked: s('danger', ShieldAlert, 'Blocked'),
  // Approvals
  // Ember: an approval waiting on a person (D-206).
  pending: s('approval', Hourglass, 'Pending'),
  approved: s('success', CircleCheck, 'Approved'),
  rejected: s('danger', Ban, 'Rejected'),
  withdrawn: s('secondary', Ban, 'Withdrawn'),
  sla_breached: s('danger', ClockAlert, 'Past SLA'),
  // Flows, contracts, agents
  active: s('success', CircleDot, 'Active'),
  paused: s('secondary', Pause, 'Paused'),
  draft: s('outline', Pencil, 'Draft'),
  deprecated: s('secondary', Pause, 'Deprecated'),
  // Knowledge sources
  indexing: s('info', LoaderCircle, 'Indexing', true),
  indexed: s('success', Check, 'Indexed'),
  // Model providers
  connected: s('success', PlugZap, 'Connected'),
  disconnected: s('secondary', Unplug, 'Not connected'),
  // Decision engines (D-307)
  set_up: s('success', CircleCheck, 'Set up'),
  not_set_up: s('secondary', CircleDashed, 'Not set up'),
  // D-309: set up before Jev needed an API key; decision agents skip turns until one is added.
  needs_key: s('warning', KeyRound, 'Needs an API key'),
  // MCP connections not checked yet (T7.10)
  untested: s('secondary', CircleDashed, 'Not tested'),
  // Keys, invites, members
  expired: s('secondary', Clock, 'Expired'),
  revoked: s('secondary', Ban, 'Revoked'),
  invited: s('outline', Mail, 'Invited'),
} as const satisfies Record<string, StatusStyle>;

export type Status = keyof typeof STATUS_MAP;

export const STATUSES = Object.keys(STATUS_MAP) as Status[];

export function isStatus(value: string): value is Status {
  return Object.hasOwn(STATUS_MAP, value);
}

/**
 * Style for a status. Unknown statuses fall back to the secondary tone, a plain circle icon and the
 * raw status word with underscores shown as spaces (prototype behaviour), so new backend values
 * still render legibly until they are added here.
 */
export function getStatusStyle(status: string): StatusStyle {
  if (isStatus(status)) return STATUS_MAP[status];
  const word = status.replaceAll('_', ' ');
  return s('secondary', Circle, word.charAt(0).toUpperCase() + word.slice(1));
}
