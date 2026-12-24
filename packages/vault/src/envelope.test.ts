// Per-organisation envelope encryption (SEC-03, ADR 0002 §4, D-116): cv2 values under one data
// key per organisation and version, wrapped by the KEK; cv1 values still open; rotation of the
// data key and of the KEK.

import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { type DataKeyStore, memoryDataKeyStore } from './data-keys';
import { type KekContext, type KekProvider, VaultError, type WrappedDek } from './kek';
import { kekKeyring } from './keyring';
import { localKekProvider } from './local-file-kek';
import { createVault } from './vault';

const key = () => Uint8Array.from(randomBytes(32));
const scope = { orgId: 'org_a', purpose: 'provider:anthropic' };
const SECRET = 'sk-ant-api03-very-secret-value-0123456789';

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultError) return error.code;
    throw error;
  }
  throw new Error('Expected a VaultError.');
}

/** Counts KEK calls, to prove the data key cache. */
function counting(inner: KekProvider): KekProvider & { wraps: number; unwraps: number } {
  const counter = {
    id: inner.id,
    keyRef: inner.keyRef,
    wraps: 0,
    unwraps: 0,
    async wrap(dek: Uint8Array, context: KekContext) {
      counter.wraps += 1;
      return inner.wrap(dek, context);
    },
    async unwrap(wrapped: WrappedDek, context: KekContext) {
      counter.unwraps += 1;
      return inner.unwrap(wrapped, context);
    },
    check: () => inner.check(),
  };
  return counter;
}

const decode = (sealed: string) =>
  JSON.parse(Buffer.from(sealed.slice(4), 'base64url').toString('utf8')) as Record<string, unknown>;

describe('per-organisation envelope (cv2)', () => {
  it('round-trips a secret under the organisation data key and never contains the plaintext', async () => {
    const keys = memoryDataKeyStore();
    const vault = createVault(localKekProvider(key()), { keys });
    const sealed = await vault.encrypt(scope, SECRET);
    expect(sealed.startsWith('cv2.')).toBe(true);
    expect(sealed).not.toContain('sk-ant');
    expect(Buffer.from(sealed.slice(4), 'base64url').toString('utf8')).not.toContain('sk-ant');
    expect(decode(sealed)).toEqual({ v: 1, n: expect.any(String), c: expect.any(String) });
    expect(await vault.decrypt(scope, sealed)).toBe(SECRET);
    // The store holds only the wrapped data key, never the plaintext data key or secret.
    const [stored] = await keys.list(scope.orgId);
    expect(stored?.wrapped.provider).toBe('local-file');
    expect(stored?.wrapped.ciphertext.byteLength).toBe(12 + 32 + 16);
  });

  it('creates one data key per organisation, shared by its secrets', async () => {
    const keys = memoryDataKeyStore();
    const vault = createVault(localKekProvider(key()), { keys });
    await vault.encrypt(scope, 'a');
    await vault.encrypt({ ...scope, purpose: 'provider:openai' }, 'b');
    await vault.encrypt({ orgId: 'org_b', purpose: 'provider:openai' }, 'c');
    expect(await keys.list('org_a')).toHaveLength(1);
    expect(await keys.list('org_b')).toHaveLength(1);
  });

  it('refuses a value moved to another organisation, purpose or data key version', async () => {
    const vault = createVault(localKekProvider(key()), { keys: memoryDataKeyStore() });
    const sealed = await vault.encrypt(scope, SECRET);
    await vault.encrypt({ orgId: 'org_b', purpose: scope.purpose }, 'other');
    expect(await codeOf(vault.decrypt({ ...scope, orgId: 'org_b' }, sealed))).toBe(
      'vault_decrypt_failed',
    );
    expect(await codeOf(vault.decrypt({ ...scope, purpose: 'provider:openai' }, sealed))).toBe(
      'vault_decrypt_failed',
    );
    await vault.rotateDataKey(scope.orgId);
    const envelope = decode(sealed);
    const relabelled = `cv2.${Buffer.from(JSON.stringify({ ...envelope, v: 2 })).toString('base64url')}`;
    expect(await codeOf(vault.decrypt(scope, relabelled))).toBe('vault_decrypt_failed');
    expect(
      await codeOf(
        vault.decrypt(scope, `cv2.${Buffer.from('{"v":9,"n":"a","c":"b"}').toString('base64url')}`),
      ),
    ).toBe('vault_decrypt_failed');
  });

  it('refuses tampered and malformed cv2 values without echoing them', async () => {
    const vault = createVault(localKekProvider(key()), { keys: memoryDataKeyStore() });
    const sealed = await vault.encrypt(scope, SECRET);
    const envelope = decode(sealed);
    const body = Buffer.from(String(envelope.c), 'base64url');
    body[0] = (body[0] ?? 0) ^ 1;
    const tampered = `cv2.${Buffer.from(JSON.stringify({ ...envelope, c: body.toString('base64url') })).toString('base64url')}`;
    expect(await codeOf(vault.decrypt(scope, tampered))).toBe('vault_decrypt_failed');
    for (const bad of [
      'cv2.',
      'cv2.e30',
      `cv2.${Buffer.from('{"v":0,"n":"a","c":"b"}').toString('base64url')}`,
    ]) {
      const error = await vault.decrypt(scope, bad).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(VaultError);
      expect((error as Error).message).not.toContain(bad);
    }
  });

  it('keeps opening cv1 values and reseals them under the organisation key', async () => {
    const kek = localKekProvider(key());
    const legacy = await createVault(kek).encrypt(scope, SECRET);
    expect(legacy.startsWith('cv1.')).toBe(true);
    const vault = createVault(kek, { keys: memoryDataKeyStore() });
    expect(await vault.decrypt(scope, legacy)).toBe(SECRET);
    expect(await vault.needsReseal(scope, legacy)).toBe(true);
    const resealed = await vault.reseal(scope, legacy);
    expect(resealed.startsWith('cv2.')).toBe(true);
    expect(await vault.needsReseal(scope, resealed)).toBe(false);
    expect(await vault.decrypt(scope, resealed)).toBe(SECRET);
  });

  it('unwraps a data key once per cache period, not once per secret', async () => {
    let clock = 0;
    const kek = counting(localKekProvider(key()));
    const keys = memoryDataKeyStore();
    const writer = createVault(kek, { keys, now: () => clock });
    const sealed = await writer.encrypt(scope, SECRET);
    const reader = createVault(kek, { keys, now: () => clock, cacheTtlMs: 1000 });
    const before = kek.unwraps;
    await reader.decrypt(scope, sealed);
    await reader.decrypt(scope, sealed);
    await reader.decrypt(scope, sealed);
    expect(kek.unwraps - before).toBe(1);
    clock = 1001;
    await reader.decrypt(scope, sealed);
    expect(kek.unwraps - before).toBe(2);
    const uncached = createVault(kek, { keys, cacheTtlMs: 0 });
    await uncached.decrypt(scope, sealed);
    await uncached.decrypt(scope, sealed);
    expect(kek.unwraps - before).toBe(4);
  });

  it('agrees on one first key when two processes seal at once', async () => {
    const keys = memoryDataKeyStore();
    const kek = localKekProvider(key());
    const [a, b] = await Promise.all([
      createVault(kek, { keys }).encrypt(scope, 'one'),
      createVault(kek, { keys }).encrypt(scope, 'two'),
    ]);
    expect(await keys.list(scope.orgId)).toHaveLength(1);
    const reader = createVault(kek, { keys });
    expect(await reader.decrypt(scope, a)).toBe('one');
    expect(await reader.decrypt(scope, b)).toBe('two');
  });
});

describe('data key rotation (D-116)', () => {
  it('seals new values with the new version and still opens old ones', async () => {
    const keys = memoryDataKeyStore();
    const vault = createVault(localKekProvider(key()), { keys });
    const old = await vault.encrypt(scope, 'old secret');
    expect(await vault.rotateDataKey(scope.orgId)).toBe(2);
    const fresh = await vault.encrypt(scope, 'new secret');
    expect(decode(fresh).v).toBe(2);
    expect(await vault.decrypt(scope, old)).toBe('old secret');
    expect(await vault.needsReseal(scope, old)).toBe(true);
    const moved = await vault.reseal(scope, old);
    expect(decode(moved).v).toBe(2);
    expect(await vault.decrypt(scope, moved)).toBe('old secret');
    const versions = await keys.list(scope.orgId);
    expect(versions.map((k) => [k.version, k.active])).toEqual([
      [1, false],
      [2, true],
    ]);
  });

  it('needs a key store for per-organisation keys', async () => {
    const vault = createVault(localKekProvider(key()));
    expect(await codeOf(vault.rotateDataKey(scope.orgId))).toBe('vault_unavailable');
  });
});

describe('KEK rotation with a key ring (ADR 0002 §4)', () => {
  it('opens data keys wrapped by the previous KEK and re-wraps them with the current one', async () => {
    const keys: DataKeyStore = memoryDataKeyStore();
    const oldKek = localKekProvider(key());
    const newKek = localKekProvider(key());
    const sealed = await createVault(oldKek, { keys }).encrypt(scope, SECRET);

    // Only the new KEK: the old data key cannot be opened.
    expect(await codeOf(createVault(newKek, { keys }).decrypt(scope, sealed))).toBe(
      'vault_decrypt_failed',
    );

    const ring = kekKeyring(newKek, [oldKek]);
    expect(ring.keyRef).toBe(newKek.keyRef);
    const vault = createVault(ring, { keys });
    expect(await vault.decrypt(scope, sealed)).toBe(SECRET);
    expect(await vault.rewrapDataKeys(scope.orgId)).toBe(1);
    expect(await vault.rewrapDataKeys(scope.orgId)).toBe(0);
    const [stored] = await keys.list(scope.orgId);
    expect(stored?.wrapped.keyRef).toBe(newKek.keyRef);

    // After the re-wrap the old KEK can be removed: the same sealed value opens with the new one.
    expect(await createVault(newKek, { keys }).decrypt(scope, sealed)).toBe(SECRET);
    await expect(ring.check()).resolves.toBeUndefined();
  });
});
