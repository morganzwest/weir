import { describe, expect, it } from 'vitest';
import type { FetchLike } from './http';
import { postTeamsCard, teamsCard } from './teams';

const URL_OK =
  'https://prod-12.uksouth.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?sig=s';

describe('Teams cards (D-219)', () => {
  it('builds an Adaptive Card with the notice, the workspace and an Open in Weir button', () => {
    const card = teamsCard({
      title: 'Approval needed',
      body: 'Early check-in for 412 · Early check-in',
      workspaceName: 'London',
      link: 'https://app.weir.morganwest.me/acme/ws_1/approvals?approval=apr_1',
    });
    const content = (card.attachments as { content: Record<string, unknown> }[])[0]?.content;
    expect(card.type).toBe('message');
    expect(content).toMatchObject({ type: 'AdaptiveCard', version: '1.4' });
    expect(JSON.stringify(content)).toContain('Weir · London');
    expect(content?.actions).toEqual([
      {
        type: 'Action.OpenUrl',
        title: 'Open in Weir',
        url: 'https://app.weir.morganwest.me/acme/ws_1/approvals?approval=apr_1',
      },
    ]);
    const plain = teamsCard({ title: 'T', body: 'B', workspaceName: 'W', link: null });
    expect(
      (plain.attachments as { content: Record<string, unknown> }[])[0]?.content.actions,
    ).toBeUndefined();
  });

  it('posts JSON without following redirects and treats 202 as delivered', async () => {
    const seen: RequestInit[] = [];
    const fetch: FetchLike = async (_url, init) => {
      seen.push(init);
      return new Response(null, { status: 202 });
    };
    await postTeamsCard(URL_OK, { type: 'message' }, { fetch });
    expect(seen[0]).toMatchObject({ method: 'POST', redirect: 'manual' });
  });

  it('refuses a URL off the Workflows hosts before calling anything', async () => {
    let called = false;
    const fetch: FetchLike = async () => {
      called = true;
      return new Response(null, { status: 202 });
    };
    await expect(
      postTeamsCard('https://169.254.169.254/latest', { type: 'message' }, { fetch }),
    ).rejects.toMatchObject({ code: 'rejected' });
    expect(called).toBe(false);
  });

  it('marks 429 and 5xx as retryable and other refusals as final', async () => {
    const answer =
      (status: number): FetchLike =>
      async () =>
        new Response('', { status });
    const fail = (status: number) =>
      postTeamsCard(URL_OK, {}, { fetch: answer(status) }).catch((e: unknown) => e);
    expect(await fail(429)).toMatchObject({ code: 'rate_limited', retryable: true });
    expect(await fail(503)).toMatchObject({ code: 'unavailable', retryable: true });
    expect(await fail(400)).toMatchObject({ code: 'rejected', retryable: false });
    expect(await fail(302)).toMatchObject({ code: 'rejected', retryable: false });
  });
});
