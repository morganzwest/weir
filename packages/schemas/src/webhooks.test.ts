import { describe, expect, it } from 'vitest';
import {
  createWebhookSchema,
  parseWebhookTestPayload,
  WEBHOOK_COPY,
  WEBHOOK_SLUG,
  webhookSlug,
  webhookSlugCandidate,
  webhookUrl,
} from './webhooks';

describe('webhookSlug', () => {
  it('derives a URL segment from the name', () => {
    expect(webhookSlug('PMS bookings')).toBe('pms-bookings');
    expect(webhookSlug('  Café — Housekeeping app!! ')).toBe('cafe-housekeeping-app');
    expect(webhookSlug('AB')).toBe('ab-hook');
    expect(webhookSlug('!!!')).toBe('hook');
    const long = webhookSlug(`${'a'.repeat(39)} b`);
    expect(long).toBe('a'.repeat(39));
    for (const name of ['PMS bookings', 'AB', '!!!', 'x'.repeat(80)]) {
      expect(webhookSlug(name)).toMatch(WEBHOOK_SLUG);
    }
  });

  it('numbers a taken slug within 40 characters', () => {
    expect(webhookSlugCandidate('pms-bookings', 1)).toBe('pms-bookings');
    expect(webhookSlugCandidate('pms-bookings', 2)).toBe('pms-bookings-2');
    expect(webhookSlugCandidate('a'.repeat(40), 3)).toBe(`${'a'.repeat(38)}-3`);
  });
});

describe('createWebhookSchema', () => {
  it('uses the prototype copy', () => {
    const bad = createWebhookSchema.safeParse({ name: 'x', eventName: 'notdotted' });
    expect(bad.success).toBe(false);
    expect(bad.error?.issues.map((i) => i.message)).toEqual([
      WEBHOOK_COPY.nameRequired,
      WEBHOOK_COPY.eventInvalid,
    ]);
    expect(
      createWebhookSchema.parse({
        name: ' Housekeeping app ',
        eventName: 'housekeeping.room.ready',
      }),
    ).toEqual({ name: 'Housekeeping app', eventName: 'housekeeping.room.ready' });
  });
});

describe('parseWebhookTestPayload', () => {
  it('accepts JSON objects only', () => {
    expect(parseWebhookTestPayload('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseWebhookTestPayload('[1]')).toEqual({
      ok: false,
      message: WEBHOOK_COPY.payloadInvalid,
    });
    expect(parseWebhookTestPayload('{')).toEqual({
      ok: false,
      message: WEBHOOK_COPY.payloadInvalid,
    });
    expect(parseWebhookTestPayload(`{"a":"${'x'.repeat(70_000)}"}`)).toEqual({
      ok: false,
      message: WEBHOOK_COPY.payloadTooLarge,
    });
  });
});

describe('webhookUrl', () => {
  it('builds the canonical D-13 path', () => {
    expect(webhookUrl('https://api.example.com/', 'ws_1', 'pms')).toBe(
      'https://api.example.com/v1/hooks/ws_1/pms',
    );
  });
});
