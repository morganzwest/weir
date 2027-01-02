import { describe, expect, it } from 'vitest';
import { readForm } from './read-form';

const URL_ENCODED = { 'content-type': 'application/x-www-form-urlencoded' };
const post = (body: BodyInit, headers?: HeadersInit) =>
  new Request('https://app.example.com/', {
    method: 'POST',
    body,
    headers,
    // Needed for a body that is a stream.
    duplex: 'half',
  } as RequestInit);

describe('readForm', () => {
  it('reads a URL-encoded form up to the limit', async () => {
    const form = await readForm(post('a=1%2B1&b=x+y', URL_ENCODED), 13);
    expect([...(form ?? [])]).toEqual([
      ['a', '1+1'],
      ['b', 'x y'],
    ]);
    expect(await readForm(post('a=1%2B1&b=x+yz', URL_ENCODED), 13)).toBeNull();
  });

  it('reads a multipart form', async () => {
    const body = new FormData();
    body.set('a', '1');
    expect((await readForm(post(body), 1_000))?.get('a')).toBe('1');
  });

  it('refuses a declared length over the limit without reading the body', async () => {
    const request = post('a=1', { ...URL_ENCODED, 'content-length': '14' });
    expect(await readForm(request, 13)).toBeNull();
    expect(request.bodyUsed).toBe(false);
  });

  it('stops reading a body without a declared length at the limit', async () => {
    let chunks = 0;
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        controller.enqueue(new Uint8Array(100).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readForm(post(endless, URL_ENCODED), 1_000)).toBeNull();
    expect(cancelled).toBe(true);
    // Streams may read a little ahead.
    expect(chunks).toBeLessThan(20);
  });

  it('refuses a request without a form', async () => {
    expect(await readForm(post('{}', { 'content-type': 'application/json' }), 1_000)).toBeNull();
    expect(await readForm(new Request('https://app.example.com/'), 1_000)).toBeNull();
  });
});
