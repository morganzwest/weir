'use client';

// Live indicator (FR-123, Appendix A shell#3, D-89, D-90): the state of this tab's live stream,
// as a dot and a word. Not a control: the Events page owns pausing (FR-26). D-354: a quiet line in
// the side panel's footer rather than a pill in the top bar.

import { LiveDot } from '@weir/ui';
import type { LiveStatus } from '../../lib/live/live-connection';
import { useLiveStatus } from '../live/live-provider';

const LABELS: Record<LiveStatus, string> = {
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting',
};

const TITLES: Record<LiveStatus, string> = {
  connecting: 'Connecting to live updates.',
  live: 'Live updates are on. New activity appears as it happens.',
  reconnecting: 'Live updates are interrupted. Reconnecting…',
};

export function LiveIndicator() {
  const status = useLiveStatus();
  return (
    <span
      role="status"
      data-live-status={status}
      title={TITLES[status]}
      className="inline-flex h-8 min-w-0 items-center overflow-hidden whitespace-nowrap text-muted-foreground"
    >
      <LiveDot live={status === 'live'} label={LABELS[status]} className="text-xs" />
    </span>
  );
}
