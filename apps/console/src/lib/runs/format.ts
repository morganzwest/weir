// Runs and Run page presentation (T2.8, prototype main-pages.md §0, §5 and §6, D-99, D-105): node
// type labels and colours, durations, money, the mini Gantt bar and the waiting alert copy. Pure,
// so the client components and unit tests share it.

import { type NodeType, parseDuration, type StepStatus } from '@weir/schemas';
import {
  BookOpen,
  Bot,
  Check,
  Circle,
  CornerDownRight,
  Database,
  Globe,
  Headset,
  Hourglass,
  IterationCw,
  LoaderCircle,
  type LucideIcon,
  Megaphone,
  Plug,
  RefreshCw,
  Scale,
  Send,
  Split,
  SquareTerminal,
  Timer,
  UserCheck,
  Workflow,
  X,
  Zap,
} from 'lucide-react';

type NodeCategory = 'trigger' | 'action' | 'code' | 'agent' | 'control' | 'human' | 'emit';

/** Node type labels and icons (prototype `NT`). */
export const NODE_TYPES_UI: Readonly<
  Record<NodeType, { label: string; icon: LucideIcon; category: NodeCategory }>
> = {
  trigger: { label: 'Trigger', icon: Zap, category: 'trigger' },
  record: { label: 'Record action', icon: Database, category: 'action' },
  http: { label: 'HTTP request', icon: Globe, category: 'action' },
  message: { label: 'Send message', icon: Send, category: 'action' },
  code: { label: 'Code (TypeScript)', icon: SquareTerminal, category: 'code' },
  agent: { label: 'Agent step', icon: Bot, category: 'agent' },
  knowledge: { label: 'Knowledge lookup', icon: BookOpen, category: 'agent' },
  condition: { label: 'Condition', icon: Split, category: 'control' },
  delay: { label: 'Delay', icon: Timer, category: 'control' },
  wait: { label: 'Await event', icon: Hourglass, category: 'control' },
  approval: { label: 'Human approval', icon: UserCheck, category: 'human' },
  emit: { label: 'Emit event', icon: Megaphone, category: 'emit' },
  mcp: { label: 'MCP tool', icon: Plug, category: 'action' },
  subflow: { label: 'Run flow', icon: Workflow, category: 'control' },
  foreach: { label: 'For each', icon: IterationCw, category: 'control' },
  handoff: { label: 'Hand off', icon: Headset, category: 'human' },
  jev: { label: 'Jev decision', icon: Scale, category: 'agent' },
};

/** Node category chip colours (CONVENTIONS §10.1 node category tokens). */
export const NODE_CATEGORY_CLASS: Readonly<Record<NodeCategory, string>> = {
  trigger: 'bg-node-trigger text-node-trigger-fg',
  action: 'bg-node-action text-node-action-fg',
  code: 'bg-node-code text-node-code-fg',
  agent: 'bg-node-agent text-node-agent-fg',
  control: 'bg-node-control text-node-control-fg',
  human: 'bg-node-human text-node-human-fg',
  emit: 'bg-node-emit text-node-emit-fg',
};

/** The timeline dot of a step (prototype: completed ok/check, running run/loader, …). */
export function stepDot(status: StepStatus): {
  icon: LucideIcon;
  className: string;
  spin: boolean;
} {
  switch (status) {
    case 'completed':
      return {
        icon: Check,
        className: 'border-transparent bg-success-bg text-success',
        spin: false,
      };
    case 'running':
      return {
        icon: LoaderCircle,
        className: 'border-transparent bg-agent-bg text-agent',
        spin: true,
      };
    case 'retrying':
      return {
        icon: RefreshCw,
        className: 'border-transparent bg-warning-bg text-warning',
        spin: true,
      };
    case 'waiting':
      return {
        icon: Hourglass,
        className: 'border-transparent bg-warning-bg text-warning',
        spin: false,
      };
    case 'failed':
      return { icon: X, className: 'border-transparent bg-danger-bg text-danger', spin: false };
    case 'skipped':
      return {
        icon: CornerDownRight,
        className: 'bg-background text-muted-foreground',
        spin: false,
      };
    default:
      return { icon: Circle, className: 'bg-background text-muted-foreground', spin: false };
  }
}

const numbers = new Intl.NumberFormat('en-GB');
const pounds4 = new Intl.NumberFormat('en-GB', {
  style: 'currency',
  currency: 'GBP',
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
});

/** Prototype `fmtDur`: `–` (null), `640ms`, `4.2s`, `3m 12s`, `2h 5m`. */
export function formatDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '–';
  const total = Math.max(0, Math.round(ms));
  if (total < 1000) return `${total}ms`;
  if (total < 60_000) return `${(Math.floor(total / 100) / 10).toFixed(1)}s`;
  const seconds = Math.floor(total / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** Model cost from integer micro-pence (D-99) as `£0.0123` (prototype `gbp4`). */
export function formatCost(microPence: number): string {
  return pounds4.format(microPence / 100_000_000);
}

/** Agent cost cell: `£0.0123`, or `–` when nothing was spent. */
export function formatCostCell(microPence: number): string {
  return microPence > 0 ? formatCost(microPence) : '–';
}

export function formatInteger(n: number): string {
  return numbers.format(n);
}

/** `1 call`, `3 calls`. */
export function pluralise(n: number, word: string): string {
  return `${numbers.format(n)} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * How long a run has taken: until it ended, or until now while it is active; null while it is
 * still queued and has not started.
 */
export function runDurationMs(
  run: { startedAt: string | null; endedAt: string | null },
  now: number,
): number | null {
  if (!run.startedAt) return null;
  const end = run.endedAt ? Date.parse(run.endedAt) : now;
  return Math.max(0, end - Date.parse(run.startedAt));
}

/**
 * The mini Gantt bar of a step (prototype): left = offset from the run's start, width = the
 * step's duration over the run's span (at least 1%), both in percent and clamped to the track.
 */
export function ganttBar(
  step: { startedAt: string; endedAt: string | null },
  run: { startedAt: string | null; createdAt: string; endedAt: string | null },
  now: number,
): { left: number; width: number } {
  const t0 = Date.parse(run.startedAt ?? run.createdAt);
  const span = Math.max(1, (run.endedAt ? Date.parse(run.endedAt) : now) - t0);
  const start = Date.parse(step.startedAt);
  const end = step.endedAt ? Date.parse(step.endedAt) : now;
  const left = Math.min(99, Math.max(0, ((start - t0) / span) * 100));
  const width = Math.min(100 - left, Math.max(1, ((end - start) / span) * 100));
  return { left: round2(left), width: round2(width) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A duration for alert copy: `45 s`, `12 min`, `2 h 5 min`, `3 d` (whole units, British spacing).
 */
export function formatSpan(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

/** A D-11 duration from a flow (`PT15M`, `15m`) as words for people (`15 min`). */
export function formatFlowDuration(value: string | null): string | null {
  if (!value) return null;
  const parsed = parseDuration(value);
  return parsed.ok ? formatSpan(parsed.duration.ms) : value;
}

/**
 * "Times out in 12m 0s." / "Timing out now." for a wait step (D-105), in the Run page's one
 * duration style (formatDuration, whole seconds).
 */
export function waitTimeoutCopy(timeoutAt: string | null, now: number): string | null {
  if (!timeoutAt) return null;
  const left = Date.parse(timeoutAt) - now;
  return left > 0 ? `Times out in ${formatWholeDuration(left)}.` : 'Timing out now.';
}

/** formatDuration without fractions or milliseconds, for live counters: `42s`, `11h 48m`. */
export function formatWholeDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : formatDuration(seconds * 1000);
}

/**
 * An SLA as the prototype words it (`SLA 15 min`, `SLA 4 hours`, `SLA 2 days`): whole days, hours or
 * minutes in words, anything else in the page's duration style (`1m 30s`).
 */
export function formatSla(value: string | null): string | null {
  if (!value) return null;
  const parsed = parseDuration(value);
  if (!parsed.ok) return value;
  const { ms } = parsed.duration;
  const count = (n: number, word: string) => `${numbers.format(n)} ${word}${n === 1 ? '' : 's'}`;
  if (ms > 0 && ms % 86_400_000 === 0) return count(ms / 86_400_000, 'day');
  if (ms > 0 && ms % 3_600_000 === 0) return count(ms / 3_600_000, 'hour');
  if (ms > 0 && ms % 60_000 === 0) return `${numbers.format(ms / 60_000)} min`;
  return formatWholeDuration(ms);
}

/** "Retrying in 12s" for a retrying step with a scheduled retry, else null. */
export function retryCopy(resumeAt: string | null, now: number): string | null {
  if (!resumeAt) return null;
  const left = Date.parse(resumeAt) - now;
  return left > 0 ? `Retrying in ${formatWholeDuration(left)}` : 'Retrying now';
}

/** Step types that act on other systems with the step's idempotency key (ADR 0007). */
const SIDE_EFFECT_TYPES: ReadonlySet<NodeType> = new Set([
  'record',
  'http',
  'message',
  'code',
  'mcp',
]);

/** What a manual retry can repeat, for the failed run alert; null when the step sends nothing. */
export function retryRepeatsCopy(
  steps: readonly { type: NodeType; status: StepStatus }[],
): string | null {
  return steps.some((s) => s.status === 'failed' && SIDE_EFFECT_TYPES.has(s.type))
    ? 'The retry sends a new idempotency key, so side effects the failed step already had, such as messages and refunds, can happen again.'
    : null;
}

/** Model calls across agent steps: a step's `agent.calls` (tool loops, fallback), else one. */
export function agentCallCount(steps: readonly { agent: { calls?: number | undefined } | null }[]) {
  return steps.reduce((sum, step) => sum + (step.agent ? (step.agent.calls ?? 1) : 0), 0);
}

/** The run's KPI "Steps": `{completed} completed of {total}`. */
export function stepsKpi(steps: readonly { status: StepStatus }[]): string {
  const completed = steps.filter((s) => s.status === 'completed').length;
  return `${numbers.format(completed)} completed of ${numbers.format(steps.length)}`;
}
