import { createHmac } from 'node:crypto';
import { signWebhookBody } from '@weir/core';
import { describe, expect, it } from 'vitest';
import { webhookBaseUrl, webhookSigningExample } from './webhook-signing';

describe('webhookBaseUrl (D-13)', () => {
  it('uses the hooks host when the domain is set, else the api', () => {
    expect(webhookBaseUrl({ domain: 'weir.morganwest.me', apiBaseUrl: 'https://x' })).toBe(
      'https://hooks.weir.morganwest.me',
    );
    expect(webhookBaseUrl({ domain: ' ', apiBaseUrl: 'http://127.0.0.1:3001/' })).toBe(
      'http://127.0.0.1:3001',
    );
  });
});

describe('webhookSigningExample (FR-113, D-124)', () => {
  const url = 'https://hooks.weir.morganwest.me/v1/hooks/ws_1/pms';

  it('posts to the endpoint with the Weir-Signature header and no secret in the code', () => {
    const code = webhookSigningExample(url);
    expect(code).toContain(`await fetch("${url}"`);
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the example's own template literal.
    expect(code).toContain('"Weir-Signature": `t=${t},v1=${v1}`');
    expect(code).toContain('process.env.WEIR_WEBHOOK_SECRET');
    expect(code).not.toMatch(/whsec_/);
  });

  it('signs exactly what the api verifies', () => {
    // The example's recipe, run with a known secret and time, matches the server's signer.
    const secret = 'whsec_test';
    const body = JSON.stringify({ reservationId: 'AA-24811' });
    const t = 1_765_000_000;
    const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    expect(`t=${t},v1=${v1}`).toBe(signWebhookBody(secret, body, t));
  });
});
