import { describe, expect, it } from 'vitest';
import {
  clearHubspotInstallCookie,
  hubspotInstallCookieOptions,
  hubspotInstallReturnPath,
  readHubspotInstallCookie,
} from './hubspot-install';

const CALLBACK = 'https://app.weir.example/api/integrations/hubspot/callback';

describe('Connect with HubSpot cookie (D-242)', () => {
  it('is httpOnly, Lax, Secure on https and sent only to the callback for ten minutes', () => {
    expect(hubspotInstallCookieOptions(CALLBACK)).toEqual({
      path: '/api/integrations/hubspot/callback',
      maxAge: 600,
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
    });
    expect(
      hubspotInstallCookieOptions('http://localhost:3000/api/integrations/hubspot/callback').secure,
    ).toBe(false);
  });

  it('is deleted on the same path', () => {
    expect(clearHubspotInstallCookie(CALLBACK)).toBe(
      'weir_hubspot_install=; Path=/api/integrations/hubspot/callback; Max-Age=0; HttpOnly; SameSite=Lax; Secure',
    );
  });

  it('is read from a Cookie header among others', () => {
    expect(readHubspotInstallCookie('a=1; weir_hubspot_install=abc~d=ef; b=2')).toBe('abc~d=ef');
    expect(readHubspotInstallCookie('a=1')).toBeUndefined();
    expect(readHubspotInstallCookie(null)).toBeUndefined();
  });
});

describe('Connect with HubSpot return path', () => {
  it('says connected, connected again or why not', () => {
    const ws = 'ws_01jzzzzzzzzzzzzzzzzzzzzzzz';
    expect(
      hubspotInstallReturnPath('arvel', ws, {
        ok: true,
        connectionId: 'hsc_01jzzzzzzzzzzzzzzzzzzzzzzz',
        created: true,
      }),
    ).toBe(
      `/arvel/${ws}/settings/integrations?hubspot=connected&connection=hsc_01jzzzzzzzzzzzzzzzzzzzzzzz`,
    );
    expect(
      hubspotInstallReturnPath('arvel', ws, { ok: true, connectionId: 'hsc_1', created: false }),
    ).toContain('hubspot=reconnected');
    expect(hubspotInstallReturnPath('arvel', ws, { ok: false, reason: 'denied' })).toBe(
      `/arvel/${ws}/settings/integrations?hubspot=failed&reason=denied`,
    );
  });
});
