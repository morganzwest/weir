// Events (T1.8, SPEC FR-20, FR-25, FR-26, prototype main-pages.md §4). The server renders the first
// page for the filters in the URL, the status counts and the known event names; the client view
// keeps them live (D-91) and handles paging, the sheet, sending and replay.

import { can } from '@weir/auth';
import { countEvents, listEventNames, listEvents } from '@weir/core';
import { EVENT_SHEET_PARAM, parseEventFilters } from '@weir/schemas';
import type { Metadata } from 'next';
import { getTenantContext } from '../../../../server/tenant-context';
import { EventsView } from './events-view';

export const metadata: Metadata = { title: 'Events' };

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function EventsPage({
  params,
  searchParams,
}: PageProps<'/[org]/[ws]/events'>) {
  const ctx = await getTenantContext(params);
  const query = await searchParams;
  const filters = parseEventFilters(query);
  const [page, counts, names] = await Promise.all([
    listEvents(ctx, { filters }),
    countEvents(ctx),
    listEventNames(ctx),
  ]);
  const eventId = first(query[EVENT_SHEET_PARAM]);
  const { org, ws } = await params;

  return (
    <EventsView
      params={{ org, ws }}
      base={`/${encodeURIComponent(ctx.org.slug)}/${encodeURIComponent(ctx.workspace.id)}`}
      workspaceId={ctx.workspace.id}
      timeZone={ctx.org.timeZone}
      canSend={can(ctx, 'events:send')}
      initialFilters={filters}
      initialPage={page}
      initialCounts={counts}
      initialNames={names}
      initialEventId={eventId && eventId.length <= 100 ? eventId : null}
      initialSendOpen={first(query.send) === '1'}
    />
  );
}
