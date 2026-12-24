import type * as React from 'react';
import { Badge } from '../components/badge';
import { cn } from '../lib/utils';
import { getStatusStyle, type Status } from './status-map';

type StatusBadgeProps = Omit<React.ComponentProps<'span'>, 'children'> & {
  /** A known status (see status-map.ts). Unknown values render a neutral fallback. */
  status: Status | (string & {});
  /** Override the word, keeping the status style. */
  label?: string;
};

/** Status as icon + word, styled from the single status map (CONVENTIONS §10.2). */
function StatusBadge({ status, label, className, ...props }: StatusBadgeProps) {
  const style = getStatusStyle(status);
  const Icon = style.icon;
  return (
    <Badge variant={style.tone} data-status={status} className={className} {...props}>
      <Icon aria-hidden="true" className={cn(style.spin && 'animate-spin')} />
      {label ?? style.label}
    </Badge>
  );
}

export { StatusBadge, type StatusBadgeProps };
