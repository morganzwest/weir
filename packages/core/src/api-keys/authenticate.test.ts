import type { ApiKeyCredential, ApiKeyId, OrgId, WorkspaceId } from '@weir/db';
import { describe, expect, it } from 'vitest';
import { apiKeyRequestContext, evaluateApiKey } from './authenticate';
import { generateApiKeySecret, hashApiKeySecret } from './secret';

const now = new Date('2026-12-05T10:00:00.000Z');
const secret = generateApiKeySecret();

function credential(patch: Partial<ApiKeyCredential> = {}): ApiKeyCredential {
  return {
    id: 'key_01kbqz3t5ee8j9w0r5w1y2z3a4' as ApiKeyId,
    orgId: 'org_01kbqz3t5ee8j9w0r5w1y2z3a4' as OrgId,
    workspaceId: 'ws_01kbqz3t5ee8j9w0r5w1y2z3a4' as WorkspaceId,
    secretHash: hashApiKeySecret(secret),
    scopes: ['ledger:read', 'events:write'],
    status: 'active',
    expiresAt: null,
    ...patch,
  };
}

describe('evaluateApiKey (D-86)', () => {
  it('accepts an active key whose secret matches, with scopes in canonical order', () => {
    expect(evaluateApiKey(secret, credential(), now)).toEqual({
      ok: true,
      key: {
        id: credential().id,
        orgId: credential().orgId,
        workspaceId: credential().workspaceId,
        prefix: secret.slice(0, 12),
        scopes: ['events:write', 'ledger:read'],
        expiresAt: null,
      },
    });
  });

  it('drops scopes it does not know', () => {
    const result = evaluateApiKey(secret, credential({ scopes: ['events:write', 'root'] }), now);
    expect(result.ok && result.key.scopes).toEqual(['events:write']);
  });

  it('refuses unknown keys and wrong secrets as invalid', () => {
    expect(evaluateApiKey(secret, null, now)).toEqual({ ok: false, reason: 'invalid' });
    const other = generateApiKeySecret();
    expect(evaluateApiKey(`${secret.slice(0, 12)}${other.slice(12)}`, credential(), now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });

  it('says revoked or expired only when the secret matched', () => {
    expect(evaluateApiKey(secret, credential({ status: 'revoked' }), now)).toEqual({
      ok: false,
      reason: 'revoked',
    });
    expect(
      evaluateApiKey(secret, credential({ expiresAt: '2026-12-05T10:00:00.000Z' }), now),
    ).toEqual({ ok: false, reason: 'expired' });
    expect(
      evaluateApiKey(secret, credential({ expiresAt: '2026-12-05T10:00:00.001Z' }), now).ok,
    ).toBe(true);
    const wrong = `${secret.slice(0, 12)}${generateApiKeySecret().slice(12)}`;
    expect(evaluateApiKey(wrong, credential({ status: 'revoked' }), now)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(
      evaluateApiKey(wrong, credential({ expiresAt: '2026-01-01T00:00:00.000Z' }), now),
    ).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses a revoked key before looking at expiry', () => {
    expect(
      evaluateApiKey(
        secret,
        credential({ status: 'revoked', expiresAt: '2026-01-01T00:00:00.000Z' }),
        now,
      ),
    ).toEqual({ ok: false, reason: 'revoked' });
  });
});

describe('apiKeyRequestContext (D-78, D-86)', () => {
  it('scopes the request to the key workspace and binds principal and source to the key', () => {
    const result = evaluateApiKey(secret, credential(), now);
    if (!result.ok) throw new Error('expected ok');
    const prefix = secret.slice(0, 12);
    expect(apiKeyRequestContext(result.key)).toEqual({
      tenant: {
        orgId: credential().orgId,
        workspaceIds: [credential().workspaceId],
        actor: { kind: 'api_key', id: credential().id, label: `API key ${prefix}` },
      },
      principal: {
        kind: 'api_key',
        keyId: credential().id,
        workspaceId: credential().workspaceId,
        via: 'api',
      },
      source: { kind: 'api', id: credential().id, label: `API key ${prefix}` },
    });
    expect(apiKeyRequestContext(result.key, 'mcp').source.kind).toBe('mcp');
  });
});
