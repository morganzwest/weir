import { describe, expect, it } from 'vitest';
import { config } from './proxy';

// SEC-07, D-175, D-183: the proxy that sets the CSP runs for every document, including every
// console page under an org slug. Only whole-segment exclusions skip it.
const [matcher] = config.matcher;
const runsFor = (path: string) => new RegExp(`^${matcher?.source}$`).test(path);

describe('proxy matcher (SEC-07, D-183)', () => {
  it('runs for console pages, including org slugs that start with an excluded word', () => {
    for (const path of [
      '/sign-in',
      '/acme/ws_01j9z3/runs',
      '/health-first-clinic/ws_01j9z3/runs',
      '/healthcare/ws_01j9z3/overview',
      '/faviconxico/ws_01j9z3/overview',
      '/favicon-icons/ws_01j9z3/overview',
    ]) {
      expect(runsFor(path), path).toBe(true);
    }
  });

  it('skips the API, static assets, the health check, SAML and the live stream', () => {
    for (const path of [
      '/api/auth/session',
      '/_next/static/chunks/main.js',
      '/_next/image',
      '/favicon.ico',
      '/health',
      '/health/',
      '/sso/saml/acs',
      '/v1/stream',
    ]) {
      expect(runsFor(path), path).toBe(false);
    }
  });
});
