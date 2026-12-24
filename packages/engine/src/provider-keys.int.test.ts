// The engine's secrets against the real migrations (SEC-03, D-116, D-117): provider keys and
// connection credentials sealed under per-organisation data keys open only in their own
// organisation; values sealed before T3.3 (cv1) still open; the KEK is reachable through a key
// ring during a KEK change.

import { randomBytes } from 'node:crypto';
import {
  closeDatabase,
  configureDatabase,
  connections,
  newId,
  orgDataKeyStore,
  providerCredentials,
  runMigrations,
  withTenant,
} from '@weir/db';
import { connectionSecretPurpose, providerSecretPurpose } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, kekKeyring, localKekProvider, type Vault } from '@weir/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storedConnections } from './connection-store';
import { PROVIDER_KEY_COPY, ProviderKeyError, storedProviderKeys } from './provider-keys';
import { makeTenant, type Tenant } from './test/harness';

let pg: TestPostgres;
const kek = localKekProvider(Uint8Array.from(randomBytes(32)));
const vault = createVault(kek, { keys: orgDataKeyStore() });
const KEY = 'sk-ant-api03-engine-secret-0123456789';

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function storeProviderKey(t: Tenant, sealWith: Vault = vault): Promise<void> {
  const encryptedKey = await sealWith.encrypt(
    { orgId: t.orgId, purpose: providerSecretPurpose('anthropic') },
    KEY,
  );
  await withTenant(t.ctx, (tx) =>
    tx.insert(providerCredentials).values({
      id: newId('pcr'),
      orgId: t.orgId,
      provider: 'anthropic',
      status: 'connected',
      encryptedKey,
      keyHint: 'sk-ant…6789',
      routing: 'eu',
    }),
  );
}

describe('provider key resolver (T3.8 groundwork)', () => {
  it('opens the connected key of the organisation only', async () => {
    const a = await makeTenant();
    const b = await makeTenant();
    await storeProviderKey(a);
    const resolver = storedProviderKeys(createVault(kek, { keys: orgDataKeyStore() }));
    expect(await resolver.resolve(a.orgId, 'anthropic')).toEqual({
      provider: 'anthropic',
      apiKey: KEY,
      routing: 'eu',
      endpoint: null,
    });
    expect(await resolver.resolve(a.orgId, 'openai')).toBeNull();
    expect(await resolver.resolve(b.orgId, 'anthropic')).toBeNull();
  });

  it('reports a key it cannot open without the key or sealed text', async () => {
    const t = await makeTenant();
    await storeProviderKey(t);
    const other = createVault(localKekProvider(Uint8Array.from(randomBytes(32))), {
      keys: orgDataKeyStore(),
    });
    const error = await storedProviderKeys(other)
      .resolve(t.orgId, 'anthropic')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderKeyError);
    expect((error as ProviderKeyError).retryable).toBe(false);
    expect((error as ProviderKeyError).message).toBe(PROVIDER_KEY_COPY.unreadable('anthropic'));
    expect(JSON.stringify(error)).not.toContain(KEY);
  });
});

describe('connections on the per-organisation vault', () => {
  async function storeConnection(t: Tenant, sealWith: Vault) {
    const id = newId('conn');
    const configEnc = await sealWith.encrypt(
      { orgId: t.orgId, purpose: connectionSecretPurpose(id) },
      JSON.stringify({ headers: { Authorization: 'Bearer sk_live_secret' } }),
    );
    await withTenant(t.ctx, (tx) =>
      tx.insert(connections).values({
        id,
        orgId: t.orgId,
        workspaceId: t.ws,
        name: 'Payments',
        baseUrl: 'https://api.payments.example/v1',
        headerNames: ['Authorization'],
        configEnc,
      }),
    );
    return { id, configEnc };
  }

  it('opens cv2 values and the cv1 values sealed before T3.3', async () => {
    const t = await makeTenant();
    const modern = await storeConnection(t, vault);
    const legacy = await storeConnection(t, createVault(kek));
    expect(modern.configEnc.startsWith('cv2.')).toBe(true);
    expect(legacy.configEnc.startsWith('cv1.')).toBe(true);
    const resolver = storedConnections(createVault(kek, { keys: orgDataKeyStore() }));
    for (const { id } of [modern, legacy]) {
      expect((await resolver.resolve({ orgId: t.orgId, workspaceId: t.ws }, id))?.headers).toEqual({
        Authorization: 'Bearer sk_live_secret',
      });
    }
  });

  it('keeps working through a KEK change: key ring, re-wrap, then the new KEK alone', async () => {
    const t = await makeTenant();
    const { id } = await storeConnection(t, vault);
    const next = localKekProvider(Uint8Array.from(randomBytes(32)));
    const ring = createVault(kekKeyring(next, [kek]), { keys: orgDataKeyStore() });
    expect(await ring.rewrapDataKeys(t.orgId)).toBe(1);
    const afterMove = storedConnections(createVault(next, { keys: orgDataKeyStore() }));
    expect((await afterMove.resolve({ orgId: t.orgId, workspaceId: t.ws }, id))?.name).toBe(
      'Payments',
    );
  });
});
