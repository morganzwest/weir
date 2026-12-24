import { describe, expect, it } from 'vitest';
import {
  isPublicHttps,
  providerEventTypes,
  webhookAddress,
  webhookStatusLine,
} from './webhook-setup';

describe('webhook setup (D-353)', () => {
  it('builds the address each provider sends to', () => {
    expect(webhookAddress('Stripe', 'https://hooks.weir.example/', 'stc_1')).toBe(
      'https://hooks.weir.example/v1/hooks/stripe/stc_1',
    );
    expect(webhookAddress('Aircall', 'https://hooks.weir.example', 'acn_1')).toBe(
      'https://hooks.weir.example/v1/hooks/aircall/acn_1',
    );
  });

  it('accepts only public https addresses', () => {
    expect(isPublicHttps('https://hooks.weir.example/v1/hooks/aircall/acn_1')).toBe(true);
    expect(isPublicHttps('http://hooks.weir.example/x')).toBe(false);
    expect(isPublicHttps('http://api:3001/v1/hooks/aircall/acn_1')).toBe(false);
    expect(isPublicHttps('https://api:3001/x')).toBe(false);
    expect(isPublicHttps('https://localhost/x')).toBe(false);
    expect(isPublicHttps('https://192.168.1.4/x')).toBe(false);
    expect(isPublicHttps('not a url')).toBe(false);
  });

  it('lists the provider’s own event names to tick', () => {
    expect(providerEventTypes('Stripe', ['stripe.payment.failed'])).toEqual([
      'payment_intent.payment_failed',
    ]);
    expect(providerEventTypes('Aircall', [])).toEqual([
      'call.ended',
      'call.voicemail_left',
      'call.tagged',
      'contact.created',
    ]);
  });

  it('says who made the webhook', () => {
    expect(webhookStatusLine('Stripe', 'weir')).toContain('Weir created');
    expect(webhookStatusLine('Aircall', 'manual')).toContain('You added');
    expect(webhookStatusLine('Aircall', 'none')).toContain('no events arrive');
  });
});
