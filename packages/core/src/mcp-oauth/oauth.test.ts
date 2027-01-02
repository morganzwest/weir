// Pure parts of the workspace MCP server's OAuth (D-264, D-265): secrets, PKCE, redirect URI
// matching, authorization redirects and access token decisions.

import type {
  OAuthClientId,
  OAuthGrantId,
  OAuthTokenCredential,
  OAuthTokenId,
  OrgId,
  UserId,
  WorkspaceId,
} from '@weir/db';
import { MCP_OAUTH_SECRET_PATTERNS, mcpOAuthPrefix } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { evaluateMcpAccessToken, mcpOAuthRequestContext } from './authenticate';
import { authorizationRedirect, redirectUriMatches } from './consent';
import {
  generateMcpOAuthSecret,
  hashMcpOAuthSecret,
  mcpOAuthSecretMatches,
  pkceMatches,
  pkceS256,
} from './secret';

const VERIFIER = 'weir-pkce-verifier-0123456789-abcdefghijklmnopqrstuvwxyz';

describe('MCP OAuth secrets (D-264)', () => {
  it('has a tag and 40 characters of the API key alphabet, and is found by its prefix', () => {
    for (const kind of ['clientSecret', 'code', 'access', 'refresh'] as const) {
      const secret = generateMcpOAuthSecret(kind);
      expect(secret).toMatch(MCP_OAUTH_SECRET_PATTERNS[kind]);
      expect(mcpOAuthPrefix(secret)).toBe(secret.slice(0, 12));
    }
    expect(generateMcpOAuthSecret('access')).not.toBe(generateMcpOAuthSecret('access'));
  });

  it('uses every random byte without bias (the alphabet has 32 characters)', () => {
    const secret = generateMcpOAuthSecret('code', (n) => Buffer.alloc(n, 0xff));
    expect(secret).toBe(`wac_${'z'.repeat(40)}`);
  });

  it('stores only a hash that matches the whole secret', () => {
    const secret = generateMcpOAuthSecret('refresh');
    const hash = hashMcpOAuthSecret(secret);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(secret.slice(4));
    expect(mcpOAuthSecretMatches(secret, hash)).toBe(true);
    const otherEnd = secret.endsWith('0') ? '1' : '0';
    expect(mcpOAuthSecretMatches(`${secret.slice(0, -1)}${otherEnd}`, hash)).toBe(false);
    expect(mcpOAuthSecretMatches(secret, 'not-a-hash')).toBe(false);
  });
});

describe('PKCE S256 (RFC 7636)', () => {
  it('is the base64url SHA-256 of the verifier, 43 characters without padding', () => {
    const challenge = pkceS256(VERIFIER);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(pkceMatches(VERIFIER, challenge)).toBe(true);
  });

  it('refuses another verifier, a short one and the plain method', () => {
    const challenge = pkceS256(VERIFIER);
    expect(pkceMatches(`${VERIFIER}x`, challenge)).toBe(false);
    expect(pkceMatches('short', pkceS256('short'))).toBe(false);
    // `plain`: the challenge is the verifier itself.
    const plain = 'a'.repeat(43);
    expect(pkceMatches(plain, plain)).toBe(false);
  });
});

describe('redirectUriMatches (D-264)', () => {
  const registered = ['https://client.example/callback', 'http://127.0.0.1:33418/callback'];

  it('accepts exactly a registered URI', () => {
    expect(redirectUriMatches(registered, 'https://client.example/callback')).toBe(true);
    expect(redirectUriMatches(registered, 'https://client.example/callback?x=1')).toBe(false);
    expect(redirectUriMatches(registered, 'https://client.example/other')).toBe(false);
    expect(redirectUriMatches(registered, 'https://evil.example/callback')).toBe(false);
  });

  it('lets a loopback URI use any port (RFC 8252 §7.3), nothing else', () => {
    expect(redirectUriMatches(registered, 'http://127.0.0.1:50000/callback')).toBe(true);
    expect(redirectUriMatches(registered, 'http://127.0.0.1:50000/other')).toBe(false);
    expect(redirectUriMatches(registered, 'http://localhost:50000/callback')).toBe(false);
    expect(
      redirectUriMatches(['https://client.example:8443/cb'], 'https://client.example/cb'),
    ).toBe(false);
  });
});

describe('authorizationRedirect', () => {
  it('adds the parameters to the query and keeps the registered ones', () => {
    const url = authorizationRedirect('https://client.example/cb?tenant=1', {
      code: 'wac_x',
      state: 'a b&c',
      error: null,
    });
    const parsed = new URL(url);
    expect(parsed.searchParams.get('tenant')).toBe('1');
    expect(parsed.searchParams.get('code')).toBe('wac_x');
    expect(parsed.searchParams.get('state')).toBe('a b&c');
    expect(parsed.searchParams.has('error')).toBe(false);
  });

  it('works for private-use schemes', () => {
    expect(
      authorizationRedirect('cursor://anysphere.cursor-mcp/oauth/callback', { code: 'c' }),
    ).toBe('cursor://anysphere.cursor-mcp/oauth/callback?code=c');
  });
});

describe('evaluateMcpAccessToken (D-264)', () => {
  const now = new Date('2026-12-08T10:00:00.000Z');
  const token = generateMcpOAuthSecret('access');
  const credential = (patch: Partial<OAuthTokenCredential> = {}): OAuthTokenCredential => ({
    id: 'otk_01kbqz3t5ee8j9w0r5w1y2z3a4' as OAuthTokenId,
    orgId: 'org_01kbqz3t5ee8j9w0r5w1y2z3a4' as OrgId,
    workspaceId: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4' as WorkspaceId,
    grantId: 'ogr_01kbqz3t5ee8j9w0r5w1y2z3a4' as OAuthGrantId,
    kind: 'access',
    secretHash: hashMcpOAuthSecret(token),
    status: 'active',
    expiresAt: '2026-12-08T11:00:00.000Z',
    grantStatus: 'active',
    clientId: 'ocl_01kbqz3t5ee8j9w0r5w1y2z3a4' as OAuthClientId,
    userId: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4' as UserId,
    scopes: ['contracts:call'],
    ...patch,
  });

  it('accepts an active, unexpired access token of an active grant', () => {
    expect(evaluateMcpAccessToken(token, credential(), now)).toEqual({
      ok: true,
      credential: credential(),
    });
  });

  it('does not tell unknown, wrong and refresh tokens apart', () => {
    expect(evaluateMcpAccessToken(token, null, now)).toEqual({ ok: false, reason: 'invalid' });
    const other = generateMcpOAuthSecret('access');
    expect(evaluateMcpAccessToken(other, credential(), now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(evaluateMcpAccessToken(token, credential({ kind: 'refresh' }), now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('reports revoked and expired once the token matched', () => {
    expect(evaluateMcpAccessToken(token, credential({ grantStatus: 'revoked' }), now)).toEqual({
      ok: false,
      reason: 'revoked',
    });
    expect(evaluateMcpAccessToken(token, credential({ status: 'revoked' }), now)).toEqual({
      ok: false,
      reason: 'revoked',
    });
    expect(
      evaluateMcpAccessToken(token, credential({ expiresAt: '2026-12-08T10:00:00.000Z' }), now),
    ).toEqual({ ok: false, reason: 'expired' });
  });
});

describe('mcpOAuthRequestContext (D-265)', () => {
  it('acts as the person, in the grant’s workspace only, with the grant as the source', () => {
    const context = mcpOAuthRequestContext({
      grantId: 'ogr_01kbqz3t5ee8j9w0r5w1y2z3a4' as OAuthGrantId,
      orgId: 'org_01kbqz3t5ee8j9w0r5w1y2z3a4' as OrgId,
      workspaceId: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4' as WorkspaceId,
      clientId: 'ocl_01kbqz3t5ee8j9w0r5w1y2z3a4' as OAuthClientId,
      clientName: 'Claude',
      userId: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4' as UserId,
      userName: 'Morgan West',
      scopes: ['contracts:call'],
    });
    expect(context).toEqual({
      tenant: {
        orgId: 'org_01kbqz3t5ee8j9w0r5w1y2z3a4',
        workspaceIds: ['ws_01kbqz3t5ee8j9w0r5w1y2z3a4'],
        userId: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4',
        actor: { kind: 'user', id: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4', label: 'Morgan West' },
      },
      principal: {
        kind: 'oauth',
        grantId: 'ogr_01kbqz3t5ee8j9w0r5w1y2z3a4',
        userId: 'usr_01kbqz3t5ee8j9w0r5w1y2z3a4',
        workspaceId: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4',
      },
      source: {
        kind: 'mcp',
        id: 'ogr_01kbqz3t5ee8j9w0r5w1y2z3a4',
        label: 'Claude for Morgan West',
      },
    });
  });
});
