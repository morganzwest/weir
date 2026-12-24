import { describe, expect, it } from 'vitest';
import {
  cliOsFamily,
  cliResourceWorkspace,
  cliSessionEndsAt,
  cliVersion,
  MCP_OAUTH_SECRET_PATTERNS,
  mcpConsentSchema,
  mcpResourceWorkspace,
  redirectHost,
  redirectUriIssue,
} from './mcp-oauth';

const WS = 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4';

describe('redirectUriIssue (D-264)', () => {
  it('accepts https, loopback http and private-use schemes', () => {
    expect(redirectUriIssue('https://claude.ai/api/mcp/auth_callback')).toBeNull();
    expect(redirectUriIssue('http://127.0.0.1:33418/callback')).toBeNull();
    expect(redirectUriIssue('http://localhost:6274/oauth/callback')).toBeNull();
    expect(redirectUriIssue('http://[::1]:8080/cb')).toBeNull();
    expect(redirectUriIssue('cursor://anysphere.cursor-mcp/oauth/callback')).toBeNull();
  });

  it('refuses plain http elsewhere, fragments, credentials, script schemes and relative URIs', () => {
    expect(redirectUriIssue('http://client.example/cb')).toMatch(/Use https/);
    expect(redirectUriIssue('https://client.example/cb#x')).toMatch(/fragment/);
    expect(redirectUriIssue('https://user:pw@client.example/cb')).toMatch(/user name/);
    expect(redirectUriIssue('javascript:alert(1)')).toMatch(/scheme/);
    expect(redirectUriIssue('data:text/html,hi')).toMatch(/scheme/);
    expect(redirectUriIssue('file:///etc/passwd')).toMatch(/scheme/);
    expect(redirectUriIssue('/callback')).toMatch(/absolute/);
    expect(redirectUriIssue('')).toMatch(/characters/);
  });
});

describe('redirectHost', () => {
  it('shows the host, or the scheme of an app link', () => {
    expect(redirectHost('https://claude.ai/api/mcp/auth_callback')).toBe('claude.ai');
    expect(redirectHost('http://127.0.0.1:33418/callback')).toBe('127.0.0.1:33418');
    expect(redirectHost('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(
      'anysphere.cursor-mcp',
    );
  });
});

describe('mcpResourceWorkspace (RFC 8707)', () => {
  it('reads the workspace from either MCP path on any Weir host', () => {
    expect(mcpResourceWorkspace(`https://mcp.weir.morganwest.me/v1/mcp/${WS}`)).toBe(WS);
    expect(mcpResourceWorkspace(`https://api.weir.morganwest.me/mcp/${WS}/`)).toBe(WS);
    expect(mcpResourceWorkspace(`http://127.0.0.1:3001/v1/mcp/${WS}`)).toBe(WS);
  });

  it('is null for anything else', () => {
    expect(mcpResourceWorkspace(`https://mcp.weir.morganwest.me/v1/mcp/${WS}/extra`)).toBeNull();
    expect(mcpResourceWorkspace('https://mcp.weir.morganwest.me/v1/mcp/ws_nope')).toBeNull();
    expect(mcpResourceWorkspace(`ftp://mcp.weir.morganwest.me/mcp/${WS}`)).toBeNull();
    expect(mcpResourceWorkspace('not a url')).toBeNull();
  });
});

describe('secret patterns', () => {
  it('tell the kinds apart by tag', () => {
    const body = '0123456789abcdefghjkmnpqrstvwxyz01234567';
    expect(MCP_OAUTH_SECRET_PATTERNS.access.test(`wat_${body}`)).toBe(true);
    expect(MCP_OAUTH_SECRET_PATTERNS.access.test(`wrt_${body}`)).toBe(false);
    expect(MCP_OAUTH_SECRET_PATTERNS.refresh.test(`wrt_${body}`)).toBe(true);
    expect(MCP_OAUTH_SECRET_PATTERNS.code.test(`wac_${body.toUpperCase()}`)).toBe(false);
  });
});

describe('mcpConsentSchema (D-265)', () => {
  it('needs at least one known scope and keeps them in canonical order', () => {
    expect(
      mcpConsentSchema.parse({ org: 'arvel', workspaceId: WS, scopes: ['contracts:call'] }),
    ).toEqual({ org: 'arvel', workspaceId: WS, scopes: ['contracts:call'] });
    expect(mcpConsentSchema.safeParse({ org: 'arvel', workspaceId: WS, scopes: [] }).success).toBe(
      false,
    );
    expect(
      mcpConsentSchema.safeParse({ org: 'arvel', workspaceId: WS, scopes: ['events:write'] })
        .success,
    ).toBe(false);
    expect(
      mcpConsentSchema.safeParse({ org: 'arvel', workspaceId: WS, scopes: [], extra: 1 }).success,
    ).toBe(false);
  });
});

describe('Weir CLI helpers (D-345)', () => {
  it('reads the workspace from an API v1 resource URL', () => {
    expect(
      cliResourceWorkspace(
        'https://api.weir.morganwest.me/v1/workspaces/ws_01kbqz3t5ee8j9w0r5w1y2z3a4',
      ),
    ).toBe('ws_01kbqz3t5ee8j9w0r5w1y2z3a4');
    expect(
      cliResourceWorkspace('https://api.weir.morganwest.me/mcp/ws_01kbqz3t5ee8j9w0r5w1y2z3a4'),
    ).toBeNull();
    expect(cliResourceWorkspace('not a url')).toBeNull();
  });

  it('keeps only known OS families and well-formed versions', () => {
    expect(cliOsFamily('macos')).toBe('macos');
    expect(cliOsFamily('plan9')).toBe('other');
    expect(cliVersion('0.1.0')).toBe('0.1.0');
    expect(cliVersion('0.1.0-beta.1')).toBe('0.1.0-beta.1');
    expect(cliVersion('<script>')).toBeNull();
  });

  it('ends a session 90 days after sign-in', () => {
    expect(cliSessionEndsAt('2026-12-01T00:00:00.000Z')).toBe('2027-03-01T00:00:00.000Z');
  });
});
