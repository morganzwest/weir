import { Bot, CornerDownRight, type LucideIcon, ShieldAlert, Workflow, Zap } from 'lucide-react';
import type * as React from 'react';
import { Badge } from '../components/badge';
import { cn } from '../lib/utils';
import { StatusBadge } from './StatusBadge';

// Causation trace (T2.9, SPEC FR-26, FR-78, prototype main-pages.md §4.3): every event, agent turn
// and run of one correlation, nested by cause. Presentational: the caller builds the tree
// (`getCausationTrace` in @weir/core), formats times and supplies links.
//
// Hierarchy is nested lists, so assistive technology announces the level and the size of each
// group; every link and button is in the normal tab order (no roving focus to learn).

export interface CausationTreeEvent {
  kind: 'event';
  id: string;
  ts: string;
  name: string;
  status: 'accepted' | 'blocked';
  source: { kind: string; label: string };
  test: boolean;
  replayOf: string | null;
  children: CausationTreeNode[];
}

export interface CausationTreeRun {
  kind: 'run';
  id: string;
  flowName: string;
  flowVersion: number | null;
  draftRevision: number | null;
  status: string;
  test: boolean;
  children: CausationTreeNode[];
}

export interface CausationTreeTurn {
  kind: 'turn';
  id: string;
  agentId: string;
  agentName: string;
  outcome:
    | 'working'
    | 'answered'
    | 'replied'
    | 'called'
    | 'blocked'
    | 'over_budget'
    | 'failed'
    | 'skipped';
  children: CausationTreeNode[];
}

export type CausationTreeNode = CausationTreeEvent | CausationTreeRun | CausationTreeTurn;

/** What a link renders with; defaults to `a` (pass Next's `Link` in the console). */
export type CausationTreeLink = React.ElementType<{
  href: string;
  className?: string;
  children?: React.ReactNode;
  'aria-current'?: 'true' | undefined;
}>;

export interface CausationTreeProps extends Omit<React.ComponentProps<'div'>, 'children'> {
  nodes: readonly CausationTreeNode[];
  /** Shown in the intro line, when given. */
  correlationId?: string | undefined;
  /** The event or run the page is about: bold and marked `aria-current`. */
  highlightId?: string | null | undefined;
  /** `HH:mm:ss` in the organisation's time zone. */
  formatTime: (iso: string) => string;
  /** Opens an event in place (the event sheet). Wins over `eventHref`. */
  onSelectEvent?: ((id: string) => void) | undefined;
  eventHref?: ((id: string) => string) | undefined;
  runHref?: ((id: string) => string) | undefined;
  agentHref?: ((id: string) => string) | undefined;
  linkComponent?: CausationTreeLink | undefined;
  /** More rows exist than were read: says so under the tree. */
  truncatedAt?: number | null | undefined;
}

export const CAUSATION_TREE_COPY = {
  empty: 'No events in this chain.',
  truncated: (limit: number) =>
    `This chain is longer than ${limit.toLocaleString('en-GB')} events or runs. Only the earliest are shown.`,
  turn: {
    working: 'is working on a reply',
    answered: 'answered from knowledge',
    replied: 'replied',
    called: 'called a contract',
    blocked: 'blocked by gateway',
    over_budget: 'reached its daily budget',
    failed: 'could not reply',
    skipped: 'skipped this event',
  },
} as const;

/** Indentation stops growing here so deep chains stay readable on a phone. */
const MAX_INDENT_DEPTH = 8;
const INDENT_PX = 22;

/** "v3", "Draft (rev 2)" or "Draft", as on the Runs page. */
function versionLabel(flowVersion: number | null, draftRevision: number | null): string {
  if (flowVersion !== null) return `v${flowVersion}`;
  return draftRevision !== null ? `Draft (rev ${draftRevision})` : 'Draft';
}

const linkClass =
  'rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring';

interface RowContext {
  highlightId: string | null;
  formatTime: (iso: string) => string;
  onSelectEvent: ((id: string) => void) | undefined;
  eventHref: ((id: string) => string) | undefined;
  runHref: ((id: string) => string) | undefined;
  agentHref: ((id: string) => string) | undefined;
  Link: CausationTreeLink;
}

function Avatar({ icon: Icon, tone }: { icon: LucideIcon; tone: 'muted' | 'agent' | 'danger' }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-6 flex-none place-items-center',
        tone === 'agent' ? 'rounded-lg bg-agent-bg text-agent' : 'rounded-full',
        tone === 'muted' && 'bg-muted text-foreground',
        tone === 'danger' && 'bg-danger-bg text-danger',
      )}
    >
      <Icon className="size-3.5" />
    </span>
  );
}

/** A name that links somewhere, or plain text when there is nowhere to go. */
function Target({
  ctx,
  href,
  current,
  className,
  children,
}: {
  ctx: RowContext;
  href: string | undefined;
  current: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  if (href === undefined || current) {
    return (
      <span className={className} aria-current={current ? 'true' : undefined}>
        {children}
      </span>
    );
  }
  const { Link } = ctx;
  return (
    <Link href={href} className={cn(linkClass, className)}>
      {children}
    </Link>
  );
}

function EventRow({ node, ctx }: { node: CausationTreeEvent; ctx: RowContext }) {
  const current = node.id === ctx.highlightId;
  const blocked = node.status === 'blocked';
  const nameClass = cn('break-all font-mono text-[13px]', current && 'font-semibold');
  let name: React.ReactNode;
  if (ctx.onSelectEvent && !current) {
    const select = ctx.onSelectEvent;
    name = (
      <button
        type="button"
        className={cn(linkClass, nameClass, 'cursor-pointer text-left')}
        onClick={() => select(node.id)}
      >
        {node.name}
      </button>
    );
  } else {
    name = (
      <Target ctx={ctx} href={ctx.eventHref?.(node.id)} current={current} className={nameClass}>
        {node.name}
      </Target>
    );
  }
  return (
    <>
      <Avatar icon={blocked ? ShieldAlert : Zap} tone={blocked ? 'danger' : 'muted'} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {name}
          {blocked ? <StatusBadge status="blocked" /> : null}
          {node.test ? <Badge variant="outline">test</Badge> : null}
          {node.replayOf ? <Badge variant="outline">replay</Badge> : null}
        </div>
        <div className="truncate text-muted-foreground text-xs">
          <time dateTime={node.ts} className="tabular-nums">
            {ctx.formatTime(node.ts)}
          </time>{' '}
          · {node.source.label}
        </div>
      </div>
    </>
  );
}

function RunRow({ node, ctx }: { node: CausationTreeRun; ctx: RowContext }) {
  const current = node.id === ctx.highlightId;
  return (
    <>
      <Avatar icon={Workflow} tone="muted" />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <Target
            ctx={ctx}
            href={ctx.runHref?.(node.id)}
            current={current}
            className={cn('text-[13.5px]', current ? 'font-semibold' : 'font-medium')}
          >
            {node.flowName}
          </Target>
          {node.test ? <Badge variant="outline">test</Badge> : null}
        </div>
        {/* Wraps instead of truncating, so the version stays visible in narrow, deep rows. */}
        <div className="flex min-w-0 flex-wrap gap-x-1 font-mono text-muted-foreground text-xs">
          <span className="min-w-0 max-w-full truncate">{node.id}</span>{' '}
          <span className="whitespace-nowrap">
            · {versionLabel(node.flowVersion, node.draftRevision)}
          </span>
        </div>
      </div>
      <StatusBadge status={node.status} className="flex-none" />
    </>
  );
}

function TurnRow({ node, ctx }: { node: CausationTreeTurn; ctx: RowContext }) {
  return (
    <>
      <Avatar icon={Bot} tone="agent" />
      <div className="min-w-0 flex-1 text-[13.5px]">
        <Target
          ctx={ctx}
          href={ctx.agentHref?.(node.agentId)}
          current={false}
          className="font-medium"
        >
          {node.agentName}
        </Target>{' '}
        <span
          className={
            node.outcome === 'blocked' || node.outcome === 'failed'
              ? 'text-danger'
              : node.outcome === 'over_budget'
                ? 'text-warning'
                : 'text-muted-foreground'
          }
        >
          {CAUSATION_TREE_COPY.turn[node.outcome]}
        </span>
      </div>
    </>
  );
}

function Branch({
  nodes,
  depth,
  ctx,
  label,
}: {
  nodes: readonly CausationTreeNode[];
  depth: number;
  ctx: RowContext;
  label?: string;
}) {
  return (
    <ul aria-label={label} className="flex flex-col">
      {nodes.map((node) => (
        <li key={`${node.kind}:${node.id}`} data-trace-kind={node.kind} data-trace-id={node.id}>
          <div
            className="flex items-start gap-2 py-1.5"
            style={{ paddingLeft: Math.min(depth, MAX_INDENT_DEPTH) * INDENT_PX }}
          >
            {depth > 0 ? (
              <CornerDownRight
                aria-hidden="true"
                className="mt-1 size-3.5 flex-none text-muted-foreground"
              />
            ) : null}
            {node.kind === 'event' ? (
              <EventRow node={node} ctx={ctx} />
            ) : node.kind === 'run' ? (
              <RunRow node={node} ctx={ctx} />
            ) : (
              <TurnRow node={node} ctx={ctx} />
            )}
          </div>
          {node.children.length > 0 ? (
            <Branch nodes={node.children} depth={depth + 1} ctx={ctx} />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** The causation tree of one correlation (prototype §4.3). */
function CausationTree({
  nodes,
  correlationId,
  highlightId = null,
  formatTime,
  onSelectEvent,
  eventHref,
  runHref,
  agentHref,
  linkComponent = 'a',
  truncatedAt = null,
  className,
  ...props
}: CausationTreeProps) {
  const ctx: RowContext = {
    highlightId,
    formatTime,
    onSelectEvent,
    eventHref,
    runHref,
    agentHref,
    Link: linkComponent,
  };
  return (
    <div data-slot="causation-tree" className={cn('flex flex-col gap-3', className)} {...props}>
      {correlationId ? (
        <p className="text-[13px] text-muted-foreground">
          Every event, agent turn and run sharing correlation{' '}
          <span className="break-all font-mono text-foreground">{correlationId}</span>, nested by
          cause.
        </p>
      ) : null}
      {nodes.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{CAUSATION_TREE_COPY.empty}</p>
      ) : (
        <Branch nodes={nodes} depth={0} ctx={ctx} label="Causation trace" />
      )}
      {truncatedAt !== null ? (
        <p className="text-[13px] text-muted-foreground">
          {CAUSATION_TREE_COPY.truncated(truncatedAt)}
        </p>
      ) : null}
    </div>
  );
}

export { CausationTree };
