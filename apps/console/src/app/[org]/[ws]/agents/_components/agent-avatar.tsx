// The agent avatar (prototype `.avatar.agent`): the bot icon on the agent tint (CONVENTIONS §10.1:
// anything an agent does uses the --agent token).

import { cn } from '@weir/ui';
import { Bot } from 'lucide-react';

export function AgentAvatar({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'inline-flex flex-none items-center justify-center rounded-full bg-agent-bg text-agent',
        size === 'sm' && 'size-6 [&>svg]:size-3.5',
        size === 'md' && 'size-9 [&>svg]:size-[18px]',
        size === 'lg' && 'size-12 [&>svg]:size-6',
      )}
    >
      <Bot />
    </span>
  );
}
