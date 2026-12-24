import {
  Bot,
  CalendarClock,
  Circle,
  Code,
  type LucideIcon,
  MessageSquare,
  Plug,
  User,
  Webhook,
  Workflow,
} from 'lucide-react';
import type * as React from 'react';
import { cn } from '../lib/utils';

/** Where an event came from (SPEC event `source.kind`), with the prototype's icon and word. */
export const SOURCE_KINDS = {
  agent: { icon: Bot, label: 'Agent' },
  flow: { icon: Workflow, label: 'Flow' },
  webhook: { icon: Webhook, label: 'Webhook' },
  schedule: { icon: CalendarClock, label: 'Schedule' },
  human: { icon: User, label: 'Person' },
  api: { icon: Code, label: 'HTTP API' },
  channel: { icon: MessageSquare, label: 'Channel' },
  mcp: { icon: Plug, label: 'MCP' },
} as const satisfies Record<string, { icon: LucideIcon; label: string }>;
export type SourceKind = keyof typeof SOURCE_KINDS;

type SourceLabelProps = Omit<React.ComponentProps<'span'>, 'children'> & {
  kind: SourceKind | (string & {});
  /**
   * Name to show: the agent's name for agents, the flow's name for flows ("Deleted flow" when the
   * flow no longer exists), a person's name for humans. Defaults to the kind's word.
   */
  label?: string | null | undefined;
};

/**
 * Event source: agents get the blue agent avatar with a bot icon (anything an agent did is marked
 * with `--agent`); other sources a muted round avatar with their icon.
 */
function SourceLabel({ kind, label, className, ...props }: SourceLabelProps) {
  const known = Object.hasOwn(SOURCE_KINDS, kind) ? SOURCE_KINDS[kind as SourceKind] : undefined;
  const Icon = known?.icon ?? Circle;
  const isAgent = kind === 'agent';
  return (
    <span
      data-slot="source-label"
      data-kind={kind}
      className={cn('inline-flex min-w-0 items-center gap-1 whitespace-nowrap', className)}
      {...props}
    >
      <span
        aria-hidden="true"
        className={cn(
          'inline-grid size-6 flex-none place-items-center',
          isAgent ? 'rounded-lg bg-agent-bg text-agent' : 'rounded-full bg-muted text-foreground',
        )}
      >
        <Icon className="size-3.5" />
      </span>
      <span className="truncate">{label || known?.label || kind}</span>
    </span>
  );
}

export { SourceLabel, type SourceLabelProps };
