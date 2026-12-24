// The sync of a SharePoint source, shown above its files when the row is open (D-250, FR-51): why
// the last sync failed and whether scheduled syncs go on, the site and what it reads, when it last
// synced and syncs next, and what the last round changed. Never the connection's secret.

import { type KnowledgeSyncView, SHAREPOINT_COPY, SHAREPOINT_STOPPING_ERRORS } from '@weir/schemas';
import { Alert, AlertDescription } from '@weir/ui';
import { CircleX, ExternalLink, TriangleAlert } from 'lucide-react';
import { Ago } from '../../../../../components/ago';
import { formatDateTime } from '../../../../../lib/events/format';
import { roundSummary, targetLabel } from '../../../../../lib/knowledge/sharepoint';

export function SharepointSyncDetails({
  sync,
  now,
  timeZone,
}: {
  sync: KnowledgeSyncView;
  /** Null during hydration: relative times wait for the client's clock. */
  now: number | null;
  timeZone: string;
}) {
  const stopping = sync.error !== null && SHAREPOINT_STOPPING_ERRORS.includes(sync.error);
  const next =
    sync.status === 'syncing'
      ? SHAREPOINT_COPY.syncing
      : sync.nextSyncAt === null
        ? 'Stopped'
        : formatDateTime(sync.nextSyncAt, timeZone);
  return (
    <div className="grid gap-2 pb-1 pl-6 text-[13px]">
      {sync.status === 'failed' && sync.error ? (
        <Alert variant={stopping ? 'danger' : 'warning'}>
          {stopping ? <CircleX aria-hidden="true" /> : <TriangleAlert aria-hidden="true" />}
          <AlertDescription>
            <span className="font-medium">{SHAREPOINT_COPY.syncFailed}.</span>{' '}
            {SHAREPOINT_COPY.syncErrors[sync.error]}
            {sync.nextSyncAt === null ? ` ${SHAREPOINT_COPY.syncStopped}` : null}
          </AlertDescription>
        </Alert>
      ) : null}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">Site</dt>
        <dd className="min-w-0">
          <a
            href={sync.siteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex max-w-full items-center gap-1 rounded-sm underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="truncate">{sync.siteName}</span>
            <ExternalLink aria-hidden="true" className="size-3.5 flex-none" />
            <span className="sr-only"> (opens SharePoint in a new tab)</span>
          </a>
        </dd>
        <dt className="text-muted-foreground">{SHAREPOINT_COPY.reads}</dt>
        <dd className="min-w-0 break-words">{sync.targets.map(targetLabel).join(', ')}</dd>
        <dt className="text-muted-foreground">{SHAREPOINT_COPY.lastSynced}</dt>
        <dd>
          {sync.lastSyncedAt === null ? (
            SHAREPOINT_COPY.neverSynced
          ) : now === null ? (
            formatDateTime(sync.lastSyncedAt, timeZone)
          ) : (
            <Ago iso={sync.lastSyncedAt} now={now} timeZone={timeZone} />
          )}
        </dd>
        <dt className="text-muted-foreground">{SHAREPOINT_COPY.nextSync}</dt>
        <dd>{next}</dd>
        {/* While a round runs its counts are partial, so they wait for it to finish. */}
        {sync.lastSyncedAt !== null && sync.status !== 'syncing' ? (
          <>
            <dt className="text-muted-foreground">{SHAREPOINT_COPY.lastRound}</dt>
            <dd>
              {roundSummary(sync.stats)}
              {sync.stats.skipped > 0 ? (
                <span className="block text-muted-foreground">
                  {SHAREPOINT_COPY.skipped(sync.stats.skipped)}
                </span>
              ) : null}
            </dd>
          </>
        ) : null}
      </dl>
    </div>
  );
}
