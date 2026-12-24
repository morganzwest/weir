import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import { listClosedInboxThreads } from './hubspot-shadow';

/** Two pages of an inbox's closed threads, as HubSpot answers (fixtures, no network). */
const PAGES: Record<string, unknown> = {
  first: {
    results: [
      { id: '101', inboxId: '9', status: 'CLOSED', latestMessageTimestamp: '2026-11-30T10:00:00Z' },
      {
        id: '102',
        inboxId: '9',
        status: 'CLOSED',
        latestMessageTimestamp: '2026-12-01T10:00:00Z',
        closedAt: '2026-12-01T11:00:00Z',
      },
      { id: '103', inboxId: '9', status: 'OPEN', latestMessageTimestamp: '2026-12-02T10:00:00Z' },
      { id: 'bad' },
    ],
    paging: { next: { after: 'p2' } },
  },
  second: {
    results: [
      { id: '104', inboxId: '9', status: 'CLOSED', latestMessageTimestamp: '2026-12-03T09:00:00Z' },
      { id: '105', inboxId: '7', status: 'CLOSED', latestMessageTimestamp: '2026-12-03T10:00:00Z' },
      {
        id: '106',
        inboxId: '9',
        status: 'CLOSED',
        latestMessageTimestamp: '2026-12-09T10:00:00Z',
        closedAt: '2026-12-09T10:00:00Z',
      },
    ],
  },
};

function fakeFetch() {
  const urls: URL[] = [];
  const fetch: FetchLike = async (input) => {
    const url = new URL(input);
    urls.push(url);
    const page = url.searchParams.get('after') === 'p2' ? PAGES.second : PAGES.first;
    return new Response(JSON.stringify(page), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetch, urls };
}

describe('listClosedInboxThreads (D-323)', () => {
  it('keeps the inbox’s closed threads closed in the range, newest first', async () => {
    const { fetch, urls } = fakeFetch();
    const threads = await listClosedInboxThreads(
      'tok',
      {
        inboxId: '9',
        from: new Date('2026-12-01T00:00:00.000Z'),
        to: new Date('2026-12-08T23:59:59.999Z'),
        limit: 30,
      },
      { fetch, baseUrl: 'https://hs.test' },
    );
    expect(threads.map((t) => [t.id, t.closedAt])).toEqual([
      ['104', null],
      ['102', '2026-12-01T11:00:00Z'],
    ]);
    expect(urls).toHaveLength(2);
    const first = urls[0];
    expect(first?.pathname).toBe('/conversations/v3/conversations/threads');
    expect(first?.searchParams.get('inboxId')).toBe('9');
    expect(first?.searchParams.get('threadStatus')).toBe('CLOSED');
    expect(first?.searchParams.get('latestMessageTimestampAfter')).toBe('2026-12-01T00:00:00.000Z');
  });

  it('stops at the limit and at the page cap', async () => {
    const { fetch, urls } = fakeFetch();
    const threads = await listClosedInboxThreads(
      'tok',
      {
        inboxId: '9',
        from: new Date('2026-12-01T00:00:00.000Z'),
        to: new Date('2026-12-31T00:00:00.000Z'),
        limit: 1,
        maxPages: 1,
      },
      { fetch, baseUrl: 'https://hs.test' },
    );
    expect(threads.map((t) => t.id)).toEqual(['102']);
    expect(urls).toHaveLength(1);
  });
});
