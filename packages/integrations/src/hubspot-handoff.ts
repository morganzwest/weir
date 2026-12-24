// HubSpot calls of a hand-off (D-275): assign a conversation thread to a HubSpot user and add an
// internal comment to it. Kept apart from the help desk client (hubspot.ts) so the two can change
// independently. HubSpot assigns threads to users (`A-` actors) only; there is no team assignee.

import { callJson } from './http';
import { HUBSPOT_API, type HubspotOptions } from './hubspot';

const LABEL = 'HubSpot';

const threadPath = (threadId: string) =>
  `/conversations/v3/conversations/threads/${encodeURIComponent(threadId)}`;

/** Assigns `threadId` to the HubSpot user `actorId` (`A-<userId>`). */
export async function assignHubspotThread(
  token: string,
  threadId: string,
  actorId: string,
  options: HubspotOptions = {},
): Promise<void> {
  await callJson(
    {
      method: 'PUT',
      url: `${options.baseUrl ?? HUBSPOT_API}${threadPath(threadId)}/assignee`,
      headers: { authorization: `Bearer ${token}` },
      body: { actorId },
    },
    LABEL,
    options,
  );
}

const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The body of an internal comment: only people in the inbox see it, never the guest. */
export function commentBody(text: string, senderActorId: string): Record<string, unknown> {
  return {
    type: 'COMMENT',
    text,
    richText: `<div>${escapeHtml(text).replace(/\n/g, '<br>')}</div>`,
    senderActorId,
  };
}

/** Adds an internal comment to `threadId` as `senderActorId`; returns HubSpot's message ID. */
export async function commentHubspotThread(
  token: string,
  threadId: string,
  text: string,
  senderActorId: string,
  options: HubspotOptions = {},
): Promise<string | null> {
  const answer = await callJson(
    {
      method: 'POST',
      url: `${options.baseUrl ?? HUBSPOT_API}${threadPath(threadId)}/messages`,
      headers: { authorization: `Bearer ${token}` },
      body: commentBody(text, senderActorId),
    },
    LABEL,
    options,
  );
  const id = (answer as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id.length > 0 ? id.slice(0, 100) : null;
}
