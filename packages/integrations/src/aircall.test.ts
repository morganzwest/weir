import { describe, expect, it } from 'vitest';
import {
  type AircallActionError,
  AircallConnectError,
  aircallAuthorization,
  aircallCallRef,
  aircallNoteMarker,
  checkAircallCredentials,
  createAircallWebhook,
  deleteAircallWebhook,
  runAircallAction,
  verifyAircallWebhookToken,
} from './aircall';
import type { FetchLike } from './http';

const CREDS = { apiId: 'api-id', apiToken: 'api-token' };
const KEY = 'run_01jabcdefghjkmnpqrstvwxyz0:node_1:1';

interface Seen {
  method: string;
  url: string;
  body: unknown;
  headers: Record<string, string>;
}

/** Answers by `METHOD path` (query string included); records every request. */
function fakeAircall(routes: Record<string, (body: unknown) => [number, unknown]>) {
  const seen: Seen[] = [];
  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}${u.search}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    seen.push({
      method: String(init.method),
      url,
      body,
      headers: init.headers as Record<string, string>,
    });
    expect(init.redirect).toBe('manual');
    const route = routes[key];
    if (!route) return new Response(JSON.stringify({ error: 'nope' }), { status: 404 });
    const [status, answer] = route(body);
    return new Response(answer === null ? null : JSON.stringify(answer), { status });
  };
  return { fetch, seen };
}

describe('aircallAuthorization', () => {
  it('is Basic base64(api_id:api_token)', () => {
    expect(aircallAuthorization(CREDS)).toBe(
      `Basic ${Buffer.from('api-id:api-token').toString('base64')}`,
    );
  });
});

describe('verifyAircallWebhookToken', () => {
  it('accepts only the exact token', () => {
    expect(verifyAircallWebhookToken('df76g76dpziygs567f0', 'df76g76dpziygs567f0')).toBe(true);
    expect(verifyAircallWebhookToken('df76g76dpziygs567f0', 'df76g76dpziygs567f1')).toBe(false);
    expect(verifyAircallWebhookToken('df76g76dpziygs567f0', 'df76')).toBe(false);
    expect(verifyAircallWebhookToken('df76g76dpziygs567f0', undefined)).toBe(false);
    expect(verifyAircallWebhookToken('df76g76dpziygs567f0', 42)).toBe(false);
    expect(verifyAircallWebhookToken('', '')).toBe(false);
  });
});

describe('checkAircallCredentials', () => {
  it('pings with Basic auth and reads the company name', async () => {
    const { fetch, seen } = fakeAircall({
      'GET /v1/ping': () => [200, { ping: 'pong' }],
      'GET /v1/company': () => [200, { company: { name: ' Acme Inc. ', users_count: 3 } }],
    });
    await expect(checkAircallCredentials(CREDS, { fetch })).resolves.toEqual({
      companyName: 'Acme Inc.',
    });
    expect(seen[0]?.url).toBe('https://api.aircall.io/v1/ping');
    expect(seen[0]?.headers.authorization).toBe(aircallAuthorization(CREDS));
  });

  it('carries on without the company name', async () => {
    const { fetch } = fakeAircall({ 'GET /v1/ping': () => [200, { ping: 'pong' }] });
    await expect(checkAircallCredentials(CREDS, { fetch })).resolves.toEqual({
      companyName: null,
    });
  });

  it.each([
    [403, 'refused'],
    [401, 'refused'],
    [429, 'rate_limited'],
    [503, 'unavailable'],
  ])('maps HTTP %s to %s', async (status, code) => {
    const { fetch } = fakeAircall({ 'GET /v1/ping': () => [status, { message: 'secret words' }] });
    const error = await checkAircallCredentials(CREDS, { fetch }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AircallConnectError);
    expect((error as AircallConnectError).code).toBe(code);
    expect((error as Error).message).not.toContain('secret words');
  });
});

describe('createAircallWebhook and deleteAircallWebhook', () => {
  it('creates the webhook with the events Weir reads and returns its token', async () => {
    const { fetch, seen } = fakeAircall({
      'POST /v1/webhooks': () => [
        201,
        {
          webhook: {
            webhook_id: 'c2501111-8a69-4342-bb34-bcd6cfe564ab',
            url: 'https://hooks.example.com/v1/hooks/aircall/acn_x',
            active: true,
            token: 'df76g76dpziygs567f0',
          },
        },
      ],
    });
    const webhook = await createAircallWebhook(
      CREDS,
      { url: 'https://hooks.example.com/v1/hooks/aircall/acn_x', name: 'Weir · Aircall' },
      { fetch },
    );
    expect(webhook).toEqual({
      webhookId: 'c2501111-8a69-4342-bb34-bcd6cfe564ab',
      token: 'df76g76dpziygs567f0',
    });
    expect(seen[0]?.body).toEqual({
      custom_name: 'Weir · Aircall',
      url: 'https://hooks.example.com/v1/hooks/aircall/acn_x',
      events: ['call.ended', 'call.voicemail_left', 'call.tagged', 'contact.created'],
    });
  });

  it('refuses an answer without a token', async () => {
    const { fetch } = fakeAircall({
      'POST /v1/webhooks': () => [201, { webhook: { webhook_id: 'c2501111-8a69' } }],
    });
    const error = await createAircallWebhook(CREDS, { url: 'https://x', name: 'n' }, { fetch })
      .then(() => null)
      .catch((e: unknown) => e);
    expect((error as AircallConnectError).code).toBe('webhook');
  });

  it('treats a webhook Aircall no longer has as deleted', async () => {
    const { fetch } = fakeAircall({});
    await expect(deleteAircallWebhook(CREDS, 'gone', { fetch })).resolves.toBeUndefined();
  });
});

describe('runAircallAction', () => {
  it('comment_call adds the note with Weir’s ref once', async () => {
    const ref = aircallNoteMarker(aircallCallRef(KEY, 'comment_call'));
    let comments: { content: string }[] = [];
    const { fetch, seen } = fakeAircall({
      'GET /v1/calls/812': () => [200, { call: { id: 812, comments } }],
      'POST /v1/calls/812/comments': (body) => {
        comments = [...comments, body as { content: string }];
        return [201, null];
      },
    });
    const args = { call: '812', note: 'Guest asked for a late check-out.' };
    await expect(
      runAircallAction(CREDS, 'comment_call', args, { idempotencyKey: KEY }, { fetch }),
    ).resolves.toEqual({ callId: '812', added: true });
    expect(comments[0]?.content).toBe(`Guest asked for a late check-out.\n\n${ref}`);
    // A retry (attempt 2 of the same step) finds the note.
    await expect(
      runAircallAction(
        CREDS,
        'comment_call',
        args,
        { idempotencyKey: KEY.replace(/:1$/, ':2') },
        { fetch },
      ),
    ).resolves.toEqual({ callId: '812', added: false });
    expect(seen.filter((s) => s.method === 'POST')).toHaveLength(1);
  });

  it('comment_call says when the call already has five notes', async () => {
    const { fetch } = fakeAircall({
      'GET /v1/calls/812': () => [
        200,
        { call: { comments: Array.from({ length: 5 }, () => ({ content: 'x' })) } },
      ],
    });
    const error = await runAircallAction(
      CREDS,
      'comment_call',
      { call: 812, note: 'hi' },
      { idempotencyKey: KEY },
      { fetch },
    ).catch((e: unknown) => e);
    expect((error as AircallActionError).code).toBe('too_many_notes');
  });

  it('tag_call finds the tag by name and keeps the call’s tags', async () => {
    const { fetch, seen } = fakeAircall({
      'GET /v1/tags?per_page=50&page=1': () => [
        200,
        {
          tags: [
            { id: 545, name: 'Complaint' },
            { id: 546, name: 'VIP' },
          ],
          meta: { next_page_link: null },
        },
      ],
      'GET /v1/calls/812': () => [200, { call: { tags: [{ id: 545, name: 'Complaint' }] } }],
      'POST /v1/calls/812/tags': () => [201, null],
    });
    await expect(
      runAircallAction(
        CREDS,
        'tag_call',
        { call: '812', tag: ' vip ' },
        { idempotencyKey: KEY },
        { fetch },
      ),
    ).resolves.toEqual({ callId: '812', tagId: '546', tagged: true });
    expect(seen.at(-1)?.body).toEqual({ tags: [545, 546] });

    await expect(
      runAircallAction(
        CREDS,
        'tag_call',
        { call: '812', tag: '545' },
        { idempotencyKey: KEY },
        { fetch },
      ),
    ).resolves.toEqual({ callId: '812', tagId: '545', tagged: false });
  });

  it('tag_call says when the tag does not exist', async () => {
    const { fetch } = fakeAircall({
      'GET /v1/tags?per_page=50&page=1': () => [200, { tags: [], meta: {} }],
    });
    const error = await runAircallAction(
      CREDS,
      'tag_call',
      { call: '812', tag: 'Nope' },
      { idempotencyKey: KEY },
      { fetch },
    ).catch((e: unknown) => e);
    expect((error as AircallActionError).code).toBe('missing_tag');
  });

  it('upsert_contact updates the contact with the number, or creates one', async () => {
    let found: unknown[] = [];
    const { fetch, seen } = fakeAircall({
      'GET /v1/contacts/search?phone_number=%2B447700900123&per_page=1': () => [
        200,
        { contacts: found },
      ],
      'POST /v1/contacts': () => [201, { contact: { id: 719 } }],
      'POST /v1/contacts/719': () => [200, { contact: { id: 719 } }],
    });
    const args = { phone: '+447700900123', firstName: 'Gary', email: 'gary@example.invalid' };
    await expect(
      runAircallAction(CREDS, 'upsert_contact', args, { idempotencyKey: KEY }, { fetch }),
    ).resolves.toEqual({ id: '719', created: true });
    expect(seen.at(-1)?.body).toEqual({
      first_name: 'Gary',
      phone_numbers: [{ label: 'Phone', value: '+447700900123' }],
      emails: [{ label: 'Email', value: 'gary@example.invalid' }],
    });
    found = [{ id: 719 }];
    await expect(
      runAircallAction(CREDS, 'upsert_contact', args, { idempotencyKey: KEY }, { fetch }),
    ).resolves.toEqual({ id: '719', created: false });
    expect(seen.at(-1)?.url).toBe('https://api.aircall.io/v1/contacts/719');
    expect(seen.at(-1)?.body).toEqual({ first_name: 'Gary' });
  });

  it('upsert_contact refuses a number that is not a phone number', async () => {
    const error = await runAircallAction(
      CREDS,
      'upsert_contact',
      { phone: 'call me' },
      { idempotencyKey: KEY },
    ).catch((e: unknown) => e);
    expect((error as AircallActionError).code).toBe('invalid_argument');
  });

  it('insight_card sends the title and lines', async () => {
    const { fetch, seen } = fakeAircall({
      'POST /v1/calls/812/insight_cards': () => [201, null],
    });
    await expect(
      runAircallAction(
        CREDS,
        'insight_card',
        {
          call: '812',
          title: 'Booking BK-1042',
          link: 'https://pms.example.com/bk-1042',
          lines: [{ label: 'Arrival', text: '14 December' }, { text: 'Two guests' }],
        },
        { idempotencyKey: KEY },
        { fetch },
      ),
    ).resolves.toEqual({ callId: '812', shown: true });
    expect(seen[0]?.body).toEqual({
      contents: [
        { type: 'title', text: 'Booking BK-1042', link: 'https://pms.example.com/bk-1042' },
        { type: 'shortText', text: '14 December', label: 'Arrival' },
        { type: 'shortText', text: 'Two guests' },
      ],
    });
  });

  it('insight_card refuses links that are not https and says when the call is over', async () => {
    const plain = await runAircallAction(
      CREDS,
      'insight_card',
      { call: '812', title: 'T', link: 'http://x.example.com' },
      { idempotencyKey: KEY },
    ).catch((e: unknown) => e);
    expect((plain as AircallActionError).code).toBe('invalid_argument');

    const { fetch } = fakeAircall({
      'POST /v1/calls/812/insight_cards': () => [400, { error: 'ended' }],
    });
    const over = await runAircallAction(
      CREDS,
      'insight_card',
      { call: '812', title: 'T' },
      { idempotencyKey: KEY },
      { fetch },
    ).catch((e: unknown) => e);
    expect((over as AircallActionError).message).toContain('only during a call');
  });

  it('maps Aircall failures to fixed copy and marks writes that may have happened', async () => {
    const { fetch } = fakeAircall({
      'GET /v1/calls/9': () => [200, { call: { comments: [] } }],
      'POST /v1/calls/9/comments': () => [502, { message: 'upstream said a name' }],
    });
    const error = (await runAircallAction(
      CREDS,
      'comment_call',
      { call: '9', note: 'n' },
      { idempotencyKey: KEY },
      { fetch },
    ).catch((e: unknown) => e)) as AircallActionError;
    expect(error.code).toBe('unavailable');
    expect(error.retryable).toBe(true);
    expect(error.maybeApplied).toBe(true);
    expect(error.message).not.toContain('name');

    const missing = (await runAircallAction(
      CREDS,
      'comment_call',
      { call: '10', note: 'n' },
      { idempotencyKey: KEY },
      { fetch },
    ).catch((e: unknown) => e)) as AircallActionError;
    expect(missing.code).toBe('not_found');
  });
});
