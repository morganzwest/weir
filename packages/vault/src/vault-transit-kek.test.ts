// The vault-transit KEK provider against recorded transit API traffic (fixtures/vault-transit.json,
// built by hand from the OpenBao / HashiCorp Vault transit API documentation).

import { describe, expect, it } from 'vitest';
import fixture from './fixtures/vault-transit.json' with { type: 'json' };
import { type KekContext, VaultError, type WrappedDek } from './kek';
import { vaultTransitKekProvider } from './vault-transit-kek';

interface Recorded {
  status: number;
  body: unknown;
}

function recordedTransit(
  responses: Recorded[],
  token: string | (() => string) = 's.fixture-token',
) {
  const seen: { url: string; method: string; headers: Record<string, string>; body: unknown }[] =
    [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: String(init?.method),
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
    });
    const next = responses.shift();
    if (!next) throw new Error('No recorded response left.');
    return new Response(JSON.stringify(next.body), {
      status: next.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const provider = vaultTransitKekProvider({
    address: fixture.address,
    mount: fixture.mount,
    key: fixture.key,
    token,
    fetch: fakeFetch,
  });
  return { provider, seen };
}

const dek = Uint8Array.from(Buffer.from(fixture.dek, 'base64'));
const context = fixture.context as KekContext;
const ciphertext = fixture.encrypt.response.body.data.ciphertext;

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultError) return error.code;
    throw error;
  }
  throw new Error('Expected a VaultError.');
}

describe('vault-transit KEK provider (ADR 0002 §4, recorded fixtures)', () => {
  it('wraps with transit encrypt, binding the organisation as associated data', async () => {
    const { provider, seen } = recordedTransit([fixture.encrypt.response]);
    const wrapped = await provider.wrap(dek, context);
    expect(seen[0]?.url).toBe(fixture.encrypt.request.url);
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.headers['x-vault-token']).toBe('s.fixture-token');
    expect(seen[0]?.body).toEqual(fixture.encrypt.request.body);
    expect(wrapped.provider).toBe('vault-transit');
    expect(wrapped.keyRef).toBe('transit/weir-kek');
    expect(wrapped.keyVersion).toBe('3');
    expect(Buffer.from(wrapped.ciphertext).toString('utf8')).toBe(ciphertext);
  });

  it('unwraps with transit decrypt', async () => {
    const { provider, seen } = recordedTransit([fixture.decrypt.response], () => 's.from-file');
    const wrapped: WrappedDek = {
      provider: 'vault-transit',
      keyRef: 'transit/weir-kek',
      keyVersion: '3',
      ciphertext: Uint8Array.from(Buffer.from(ciphertext, 'utf8')),
    };
    expect(Buffer.from(await provider.unwrap(wrapped, context))).toEqual(Buffer.from(dek));
    expect(seen[0]?.url).toBe(fixture.decrypt.request.url);
    expect(seen[0]?.headers['x-vault-token']).toBe('s.from-file');
    expect(seen[0]?.body).toEqual(fixture.decrypt.request.body);
  });

  it('maps a failed decrypt to decrypt_failed and a denied token to unavailable, without server text', async () => {
    const wrapped: WrappedDek = {
      provider: 'vault-transit',
      keyRef: 'transit/weir-kek',
      ciphertext: Uint8Array.from(Buffer.from(ciphertext, 'utf8')),
    };
    const failed = recordedTransit([fixture.decryptFailed.response]);
    expect(await codeOf(failed.provider.unwrap(wrapped, context))).toBe('vault_decrypt_failed');
    const denied = recordedTransit([fixture.permissionDenied.response]);
    const error = await denied.provider.wrap(dek, context).catch((e: unknown) => e);
    expect((error as VaultError).code).toBe('vault_unavailable');
    expect((error as VaultError).message).not.toContain('permission denied');
  });

  it('refuses plain http to remote hosts, bad names and an empty token', async () => {
    const base = { mount: 'transit', key: 'weir-kek', token: 't' };
    expect(() => vaultTransitKekProvider({ ...base, address: 'http://openbao.example' })).toThrow(
      VaultError,
    );
    expect(() =>
      vaultTransitKekProvider({ ...base, address: 'https://openbao.example', key: '../sys' }),
    ).toThrow(VaultError);
    expect(() =>
      vaultTransitKekProvider({ ...base, address: 'https://openbao.example', mount: 'a/../b' }),
    ).toThrow(VaultError);
    expect(vaultTransitKekProvider({ ...base, address: 'http://127.0.0.1:8200' }).keyRef).toBe(
      'transit/weir-kek',
    );
    const empty = recordedTransit([], '');
    expect(await codeOf(empty.provider.wrap(dek, context))).toBe('vault_unavailable');
    expect(empty.seen).toHaveLength(0);
  });
});

// Live smoke test, skipped by default: WEIR_LIVE_VAULT_TRANSIT=1 plus WEIR_KEK_VAULT_ADDR,
// WEIR_KEK_VAULT_KEY and WEIR_KEK_VAULT_TOKEN (for example a dev OpenBao server).
const live =
  process.env.WEIR_LIVE_VAULT_TRANSIT === '1' &&
  process.env.WEIR_KEK_VAULT_ADDR &&
  process.env.WEIR_KEK_VAULT_KEY &&
  process.env.WEIR_KEK_VAULT_TOKEN;
describe.skipIf(!live)('vault-transit KEK provider (live)', () => {
  it('round-trips a data key through the real transit key', async () => {
    const provider = vaultTransitKekProvider({
      address: String(process.env.WEIR_KEK_VAULT_ADDR),
      key: String(process.env.WEIR_KEK_VAULT_KEY),
      token: String(process.env.WEIR_KEK_VAULT_TOKEN),
      ...(process.env.WEIR_KEK_VAULT_MOUNT ? { mount: process.env.WEIR_KEK_VAULT_MOUNT } : {}),
    });
    await expect(provider.check()).resolves.toBeUndefined();
  });
});
