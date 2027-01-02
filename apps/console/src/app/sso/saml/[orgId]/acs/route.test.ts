// The size limit of the assertion consumer service (FR-12). Validation itself is covered in
// @weir/core.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const completeSsoSignIn = vi.fn();

vi.mock('@weir/core', () => ({
  completeSsoSignIn: (...args: unknown[]) => completeSsoSignIn(...args),
  SsoSignInFailed: class extends Error {},
}));
vi.mock('../../../../../server/identity', () => ({
  getIdentity: () => ({ baseUrl: 'https://app.example.com' }),
}));
vi.mock('../../../../../server/sso', () => ({ ssoDeps: async () => ({}) }));

const { POST } = await import('./route');

const post = (SAMLResponse: string) =>
  POST(
    new Request('https://app.example.com/sso/saml/org_1/acs', {
      method: 'POST',
      body: new URLSearchParams({ SAMLResponse, RelayState: '/runs' }),
    }),
    { params: Promise.resolve({ orgId: 'org_1' }) },
  );

describe('POST /sso/saml/[orgId]/acs', () => {
  beforeEach(() => {
    completeSsoSignIn.mockReset().mockResolvedValue({ kind: 'no-access' });
  });

  it('gives the posted answer to core, also when it is as long as core accepts', async () => {
    // `+` takes three characters in a URL-encoded form.
    const SAMLResponse = `${'A'.repeat(300_000)}${'+'.repeat(50_000)}`;
    const response = await post(SAMLResponse);
    expect(completeSsoSignIn).toHaveBeenCalledWith(
      'org_1',
      { SAMLResponse, RelayState: '/runs' },
      {},
    );
    expect(response.headers.get('location')).toBe('https://app.example.com/sign-in?sso=no-access');
  });

  it('sends an answer over the limit back to sign-in without looking at it', async () => {
    const response = await post('A'.repeat(500_000));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('https://app.example.com/sign-in?sso=failed');
    expect(completeSsoSignIn).not.toHaveBeenCalled();
  });
});
