import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  hubspotAppWebhookWork,
  hubspotSignatureV2,
  hubspotSignatureV3,
  hubspotSignedUri,
  hubspotWebhookWork,
  parseHubspotWebhookEvents,
  verifyHubspotAppRequest,
  verifyHubspotSignature,
} from './hubspot-webhook';

const SECRET = 'f3a9d2c1-0b5e-4f7a-9c8d-1e2f3a4b5c6d';
const URI = 'https://hooks.weir.example/v1/hooks/hubspot/hsc_01h455vb4pex5vsknk084sn02q';
const NOW = new Date('2026-12-08T10:00:00.000Z');
const body = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

describe('HubSpot webhook signatures v3 (D-238)', () => {
  it('signs method, URI, body and timestamp with HMAC-SHA256 in base64', () => {
    const raw = body([{ objectId: 1 }]);
    const timestamp = String(NOW.getTime());
    const expected = createHmac('sha256', SECRET)
      .update(`POST${URI}${new TextDecoder().decode(raw)}${timestamp}`)
      .digest('base64');
    expect(hubspotSignatureV3(SECRET, 'post', URI, raw, timestamp)).toBe(expected);
  });

  it('decodes the characters HubSpot decodes before signing', () => {
    expect(hubspotSignedUri('https://x.example/a%3Ab%2Fc%3fd%40e%2C%3B%2a%20')).toBe(
      'https://x.example/a:b/c?d@e,;*%20',
    );
  });

  it('accepts a fresh, matching signature on any of the public URLs', () => {
    const raw = body([{ objectId: 1 }]);
    const timestamp = String(NOW.getTime() - 60_000);
    const signature = hubspotSignatureV3(SECRET, 'POST', URI, raw, timestamp);
    const check = (over: Partial<Parameters<typeof verifyHubspotSignature>[0]>) =>
      verifyHubspotSignature({
        secret: SECRET,
        method: 'POST',
        uris: ['https://api.weir.example/v1/hooks/hubspot/x', URI],
        body: raw,
        signature,
        timestamp,
        now: NOW,
        ...over,
      });
    expect(check({})).toBe('ok');
    expect(check({ uris: ['https://api.weir.example/v1/hooks/hubspot/x'] })).toBe('mismatch');
    expect(check({ secret: 'another-secret-value-123' })).toBe('mismatch');
    expect(check({ body: body([{ objectId: 2 }]) })).toBe('mismatch');
    expect(check({ signature: `${signature.slice(0, -2)}AA` })).toBe('mismatch');
    expect(check({ signature: undefined })).toBe('missing');
    expect(check({ timestamp: 'yesterday' })).toBe('missing');
    expect(check({ now: new Date(NOW.getTime() + 5 * 60_000) })).toBe('expired');
    expect(check({ now: new Date(NOW.getTime() - 6 * 60_000 - 1) })).toBe('expired');
    expect(check({ now: new Date(NOW.getTime() - 6 * 60_000 + 1) })).toBe('ok');
  });
});

describe('HubSpot webhook events (D-238)', () => {
  it('reads the threads with new messages and the new tickets of this portal, once each', () => {
    const events = parseHubspotWebhookEvents(
      body([
        {
          subscriptionType: 'conversation.newMessage',
          portalId: 20000002,
          objectId: 88,
          messageType: 'MESSAGE',
        },
        {
          subscriptionType: 'conversation.newMessage',
          portalId: 20000002,
          objectId: 88,
          messageType: 'MESSAGE',
        },
        {
          subscriptionType: 'conversation.newMessage',
          portalId: 20000002,
          objectId: 89,
          messageType: 'COMMENT',
        },
        { subscriptionType: 'conversation.newMessage', portalId: 999, objectId: 90 },
        { subscriptionType: 'ticket.creation', portalId: 20000002, objectId: '501' },
        { subscriptionType: 'contact.creation', portalId: 20000002, objectId: 7 },
        { subscriptionType: 'conversation.newMessage', portalId: 20000002 },
        'junk',
      ]),
    );
    expect(events).toHaveLength(7);
    expect(hubspotWebhookWork(events ?? [], '20000002')).toEqual({
      threadIds: ['88'],
      ticketIds: ['501'],
    });
  });

  it('refuses a body that is not a JSON array', () => {
    expect(parseHubspotWebhookEvents(body({ objectId: 1 }))).toBeNull();
    expect(parseHubspotWebhookEvents(new TextEncoder().encode('not json'))).toBeNull();
    expect(parseHubspotWebhookEvents(Uint8Array.from([0xff, 0xfe]))).toBeNull();
  });
});

describe('Weir app calls (D-313)', () => {
  const ACTION = 'https://hooks.weir.example/v1/hooks/hubspot/actions/create-event';
  const raw = body({ callbackId: 'ap-1', origin: { portalId: 20000002 } });
  const timestamp = String(NOW.getTime());
  const none = { v3: undefined, timestamp: undefined, legacy: undefined, version: undefined };
  const check = (
    headers: Parameters<typeof verifyHubspotAppRequest>[0]['headers'],
    allowV2 = true,
  ) =>
    verifyHubspotAppRequest({
      secret: SECRET,
      method: 'POST',
      uris: ['https://api.weir.example/v1/hooks/hubspot/actions/create-event', ACTION],
      body: raw,
      headers,
      allowV2,
      now: NOW,
    });

  it('computes v2 as hex SHA-256 of secret, method, URI and body', () => {
    const expected = createHash('sha256')
      .update(`${SECRET}POST${ACTION}${new TextDecoder().decode(raw)}`)
      .digest('hex');
    expect(hubspotSignatureV2(SECRET, 'post', ACTION, raw)).toBe(expected);
  });

  it('accepts v3 on any candidate URI and refuses an expired one', () => {
    const v3 = hubspotSignatureV3(SECRET, 'POST', ACTION, raw, timestamp);
    expect(check({ ...none, v3, timestamp })).toBe('ok');
    expect(check({ ...none, v3, timestamp: String(NOW.getTime() - 6 * 60_000) })).toBe('expired');
    expect(check({ ...none, v3: 'AAAA', timestamp })).toBe('mismatch');
  });

  it('accepts v2 only where allowed and only when the call says v2', () => {
    const v2 = hubspotSignatureV2(SECRET, 'POST', ACTION, raw);
    expect(check({ ...none, legacy: v2, version: 'v2' })).toBe('ok');
    expect(check({ ...none, legacy: v2.toUpperCase(), version: 'V2' })).toBe('ok');
    expect(check({ ...none, legacy: v2, version: 'v2' }, false)).toBe('missing');
    expect(check({ ...none, legacy: v2, version: 'v1' })).toBe('missing');
    expect(check({ ...none, legacy: '0'.repeat(64), version: 'v2' })).toBe('mismatch');
    expect(check(none)).toBe('missing');
  });

  it('groups app-level events by HubSpot account', () => {
    const events =
      parseHubspotWebhookEvents(
        body([
          {
            subscriptionType: 'conversation.newMessage',
            portalId: 1,
            objectId: 10,
            messageType: 'MESSAGE',
          },
          { subscriptionType: 'ticket.creation', portalId: 2, objectId: 20 },
          {
            subscriptionType: 'conversation.newMessage',
            portalId: 3,
            objectId: 30,
            messageType: 'COMMENT',
          },
          { subscriptionType: 'object.creation', portalId: 2, objectId: 21 },
          { subscriptionType: 'object.creation', portalId: 2, objectId: 22, objectTypeId: '0-5' },
        ]),
      ) ?? [];
    const work = hubspotAppWebhookWork(events);
    expect([...work.keys()]).toEqual(['1', '2']);
    expect(work.get('1')).toEqual({ threadIds: ['10'], ticketIds: [] });
    expect(work.get('2')).toEqual({ threadIds: [], ticketIds: ['20', '22'] });
  });
});
