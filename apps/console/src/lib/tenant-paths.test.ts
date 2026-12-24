import { describe, expect, it } from 'vitest';
import { safeNextPath } from './safe-next-path';
import { overviewPath, requestedPath, returnPath, signInPath } from './tenant-paths';

describe('tenant paths (D-88)', () => {
  it('builds the overview path of a workspace', () => {
    expect(overviewPath('nqg', 'ws_01h2xcejqtf2nbrexx3vqjhp41')).toBe(
      '/nqg/ws_01h2xcejqtf2nbrexx3vqjhp41/overview',
    );
  });

  it('returns to the organisation or workspace after sign-in', () => {
    expect(signInPath()).toBe('/sign-in');
    expect(signInPath('nqg')).toBe('/sign-in?next=%2Fnqg');
    expect(signInPath('nqg', 'ws_1')).toBe('/sign-in?next=%2Fnqg%2Fws_1');
  });

  it('returns to the page that was asked for when there is one (D-187)', () => {
    expect(signInPath('nqg', 'ws_1', '/nqg/ws_1/runs/run_123?tab=steps')).toBe(
      `/sign-in?next=${encodeURIComponent('/nqg/ws_1/runs/run_123?tab=steps')}`,
    );
    expect(signInPath('nqg', 'ws_1', null)).toBe('/sign-in?next=%2Fnqg%2Fws_1');
    // Hostile or foreign requested paths fall back to the workspace.
    expect(signInPath('nqg', 'ws_1', '//evil.example/x')).toBe('/sign-in?next=%2Fnqg%2Fws_1');
    expect(signInPath('nqg', 'ws_1', 'https://evil.example')).toBe('/sign-in?next=%2Fnqg%2Fws_1');
    expect(returnPath('/', '/nqg/ws_1/overview')).toBe('/nqg/ws_1/overview');
  });

  it('drops Next.js internals from the requested path', () => {
    expect(requestedPath(new URL('http://x.test/nqg/ws_1/runs?_rsc=abc&status=failed'))).toBe(
      '/nqg/ws_1/runs?status=failed',
    );
    expect(requestedPath(new URL('http://x.test/nqg/ws_1/runs?_rsc=abc'))).toBe('/nqg/ws_1/runs');
  });

  it('cannot be turned into an open redirect by hostile segments', () => {
    for (const org of ['/evil.example', '\\evil.example', 'https://evil.example', '..']) {
      const url = new URL(signInPath(org, '//evil.example'), 'http://weir.invalid');
      const next = url.searchParams.get('next');
      expect(safeNextPath(next).startsWith('/')).toBe(true);
      expect(safeNextPath(next).startsWith('//')).toBe(false);
      expect(new URL(safeNextPath(next), 'http://weir.invalid').origin).toBe('http://weir.invalid');
    }
    expect(overviewPath('../admin', 'a/b')).toBe('/..%2Fadmin/a%2Fb/overview');
  });
});
