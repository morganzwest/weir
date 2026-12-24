'use client';

// A row of buttons that never wraps or spills out of its box (D-338): the buttons that fit are
// shown, the rest go into a "More actions" menu (an icon button with a menu). Use it wherever a
// header or a table row can collect more actions than its width allows. Order the actions by how
// often people use them: the last ones are the first to move into the menu.

import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@weir/ui';
import { Loader2, type LucideIcon, MoreHorizontal } from 'lucide-react';
import Link from 'next/link';
import { MEASURE_BOX_CLASS, MEASURE_CLASS, useOverflowSplit } from './use-overflow-split';

export interface OverflowAction {
  key: string;
  label: string;
  icon?: LucideIcon;
  /** A link (`href`) or a handler (`onSelect`). */
  href?: string;
  onSelect?: () => void;
  /** `primary` stays first; `destructive` is red and sits last in the menu, after a separator. */
  tone?: 'primary' | 'default' | 'destructive';
  disabled?: boolean;
  /** Shows a spinner in place of the icon while the action runs. */
  busy?: boolean;
  /** A fuller accessible name, e.g. "Pause Billing sync", when the label alone is ambiguous. */
  ariaLabel?: string;
}

function ActionIcon({ action }: { action: OverflowAction }) {
  if (action.busy) return <Loader2 aria-hidden="true" className="animate-spin" />;
  const Icon = action.icon;
  return Icon ? <Icon aria-hidden="true" /> : null;
}

const VARIANT = { primary: 'default', default: 'outline', destructive: 'outline' } as const;

function ActionButton({ action, size }: { action: OverflowAction; size: 'sm' | 'xs' }) {
  const tone = action.tone ?? 'default';
  const body = (
    <>
      <ActionIcon action={action} />
      {action.label}
    </>
  );
  const className = cn('shrink-0 whitespace-nowrap', tone === 'destructive' && 'text-danger');
  if (action.href && !action.disabled) {
    return (
      <Button variant={VARIANT[tone]} size={size} className={className} asChild>
        <Link href={action.href} aria-label={action.ariaLabel}>
          {body}
        </Link>
      </Button>
    );
  }
  return (
    <Button
      variant={VARIANT[tone]}
      size={size}
      className={className}
      disabled={action.disabled}
      onClick={action.onSelect}
      aria-label={action.ariaLabel}
    >
      {body}
    </Button>
  );
}

export function OverflowActions({
  actions,
  label = 'More actions',
  size = 'sm',
  align = 'end',
  className,
}: {
  actions: readonly OverflowAction[];
  /** Accessible name of the More button; name the thing, e.g. "More actions for Billing sync". */
  label?: string;
  size?: 'sm' | 'xs';
  align?: 'start' | 'end';
  className?: string;
}) {
  const { container, measure, split } = useOverflowSplit(actions.length);
  const hidden = split.overflow.map((index) => actions[index]).filter((a) => a !== undefined);
  const safe = hidden.filter((action) => action.tone !== 'destructive');
  const destructive = hidden.filter((action) => action.tone === 'destructive');

  return (
    // The row fills the space it is given (flex-1, w-full), so the split is measured against
    // that space and items come back out of the menu when it grows.
    <div className={cn('relative min-w-0 flex-1', className)}>
      <div aria-hidden="true" inert className={MEASURE_BOX_CLASS}>
        <div ref={measure} className={cn(MEASURE_CLASS, 'gap-2')}>
          {actions.map((action) => (
            <span key={action.key} data-overflow-item>
              <ActionButton action={action} size={size} />
            </span>
          ))}
          <span data-overflow-more>
            <Button variant="outline" size={size === 'sm' ? 'icon-sm' : 'icon-xs'} tabIndex={-1}>
              <MoreHorizontal />
            </Button>
          </span>
        </div>
      </div>
      <div
        ref={container}
        className={cn('flex w-full min-w-0 items-center gap-2', align === 'end' && 'justify-end')}
      >
        {split.visible.map((index) => {
          const action = actions[index];
          return action ? <ActionButton key={action.key} action={action} size={size} /> : null;
        })}
        {hidden.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size={size === 'sm' ? 'icon-sm' : 'icon-xs'}
                aria-label={label}
                className="shrink-0"
              >
                <MoreHorizontal aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align={align} className="min-w-44">
              {safe.map((action) => (
                <MenuAction key={action.key} action={action} />
              ))}
              {safe.length > 0 && destructive.length > 0 ? <DropdownMenuSeparator /> : null}
              {destructive.map((action) => (
                <MenuAction key={action.key} action={action} />
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </div>
  );
}

function MenuAction({ action }: { action: OverflowAction }) {
  const variant = action.tone === 'destructive' ? 'destructive' : 'default';
  if (action.href && !action.disabled) {
    return (
      <DropdownMenuItem variant={variant} asChild>
        <Link href={action.href} aria-label={action.ariaLabel}>
          <ActionIcon action={action} />
          {action.label}
        </Link>
      </DropdownMenuItem>
    );
  }
  return (
    <DropdownMenuItem
      variant={variant}
      disabled={action.disabled}
      onSelect={action.onSelect}
      aria-label={action.ariaLabel}
    >
      <ActionIcon action={action} />
      {action.label}
    </DropdownMenuItem>
  );
}
