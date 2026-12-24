// Batch Shadow (D-323): the closed conversations of one HubSpot inbox in a date range, to pick the
// tickets a shadow batch replays. Read only. Kept apart from hubspot.ts (the live inbound client)
// so the two change independently; it reuses that file's thread parser.

import { callJson } from './http';
import {
  HUBSPOT_API,
  type HubspotOptions,
  type HubspotThread,
  parseHubspotThread,
} from './hubspot';

export interface ClosedHubspotThread extends HubspotThread {
  /** When HubSpot closed it, or null when the answer did not say. */
  closedAt: string | null;
}

const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const str = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/** When a closed thread counts as closed: its close time, else its latest message. */
const closedTime = (t: ClosedHubspotThread) =>
  Date.parse(t.closedAt ?? t.latestMessageTimestamp ?? '');

/**
 * The inbox's closed threads closed between `from` and `to` (inclusive), newest first, at most
 * `limit`. HubSpot lists threads by latest message from `from` onwards, oldest first, 50 a page;
 * at most `maxPages` pages are read (default 6).
 */
export async function listClosedInboxThreads(
  token: string,
  input: { inboxId: string; from: Date; to: Date; limit: number; maxPages?: number },
  options: HubspotOptions = {},
): Promise<ClosedHubspotThread[]> {
  const found: ClosedHubspotThread[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < (input.maxPages ?? 6); page += 1) {
    const query = new URLSearchParams({
      inboxId: input.inboxId,
      threadStatus: 'CLOSED',
      sort: 'latestMessageTimestamp',
      latestMessageTimestampAfter: input.from.toISOString(),
      limit: '50',
    });
    if (cursor) query.set('after', cursor);
    const body = await callJson(
      {
        method: 'GET',
        url: `${options.baseUrl ?? HUBSPOT_API}/conversations/v3/conversations/threads?${query}`,
        headers: { authorization: `Bearer ${token}` },
      },
      'HubSpot',
      options,
    );
    const rows = obj(body).results;
    for (const row of Array.isArray(rows) ? rows : []) {
      const thread = parseHubspotThread(row);
      if (!thread || (thread.status !== null && thread.status !== 'CLOSED')) continue;
      if (thread.inboxId !== null && thread.inboxId !== input.inboxId) continue;
      const closed = { ...thread, closedAt: str(obj(row).closedAt) };
      const at = closedTime(closed);
      if (Number.isNaN(at) || at < input.from.getTime() || at > input.to.getTime()) continue;
      found.push(closed);
    }
    cursor = str(obj(obj(obj(body).paging).next).after);
    if (!cursor) break;
  }
  return found.sort((a, b) => closedTime(b) - closedTime(a)).slice(0, Math.max(0, input.limit));
}
