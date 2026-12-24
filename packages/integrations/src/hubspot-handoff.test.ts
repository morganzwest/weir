import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import { assignHubspotThread, commentBody, commentHubspotThread } from './hubspot-handoff';

interface Seen {
  url: string;
  method: string | undefined;
  body: unknown;
  auth: string | undefined;
}

function recorder(status: number, answer: unknown = null) {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    seen.push({
      url,
      method: init.method,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: (init.headers as Record<string, string>).authorization,
    });
    const body = answer === null ? null : JSON.stringify(answer);
    return new Response(status === 204 ? null : (body ?? ''), { status });
  };
  return { seen, fetch };
}

describe('HubSpot hand-off calls (D-275)', () => {
  it('assigns a thread to a user with PUT …/assignee', async () => {
    const { seen, fetch } = recorder(204);
    await assignHubspotThread('pat-token', '7788', 'A-42', { fetch, baseUrl: 'https://hs.test' });
    expect(seen).toEqual([
      {
        url: 'https://hs.test/conversations/v3/conversations/threads/7788/assignee',
        method: 'PUT',
        body: { actorId: 'A-42' },
        auth: 'Bearer pat-token',
      },
    ]);
  });

  it('adds an internal comment, escaping HTML, and returns its ID', async () => {
    const { seen, fetch } = recorder(200, { id: 'msg-1' });
    const id = await commentHubspotThread('pat-token', '7788', 'Reason: <b>late</b>\nNext', 'A-9', {
      fetch,
      baseUrl: 'https://hs.test',
    });
    expect(id).toBe('msg-1');
    expect(seen[0]?.url).toBe(
      'https://hs.test/conversations/v3/conversations/threads/7788/messages',
    );
    expect(seen[0]?.body).toEqual({
      type: 'COMMENT',
      text: 'Reason: <b>late</b>\nNext',
      richText: '<div>Reason: &lt;b&gt;late&lt;/b&gt;<br>Next</div>',
      senderActorId: 'A-9',
    });
    expect(commentBody('x', 'A-1').type).toBe('COMMENT');
  });

  it('reports refusals and outages with codes, never the body', async () => {
    const forbidden = recorder(403, {
      errors: [{ context: { requiredScopes: ['conversations.write'] } }],
    });
    await expect(
      assignHubspotThread('t', '1', 'A-1', { fetch: forbidden.fetch }),
    ).rejects.toMatchObject({ code: 'forbidden', missingScope: 'conversations.write' });
    const down = recorder(503);
    const error = await commentHubspotThread('t', '1', 'x', 'A-1', { fetch: down.fetch }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: 'unavailable', retryable: true });
    const gone = recorder(404);
    await expect(assignHubspotThread('t', '1', 'A-1', { fetch: gone.fetch })).rejects.toMatchObject(
      { code: 'not_found', retryable: false },
    );
  });
});
