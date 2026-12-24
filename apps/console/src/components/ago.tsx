// The console's one relative time (D-194, D-203, R8): "just now", "40s ago", "12m ago", "2h ago",
// "3d ago", with the full date and time in the organisation's time zone on hover and in
// `dateTime`, so every list reads the same and the exact moment is one hover away.

import { formatAgo } from '../lib/approvals/inbox';
import { formatDateTime } from '../lib/events/format';

export function Ago({
  iso,
  now,
  timeZone,
  prefix = '',
}: {
  iso: string;
  now: number;
  timeZone: string;
  /** Text before the time inside the element, for example "Last ". */
  prefix?: string;
}) {
  return (
    <time dateTime={iso} title={formatDateTime(iso, timeZone)}>
      {prefix}
      {formatAgo(iso, now)}
    </time>
  );
}
