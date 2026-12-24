import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { kekProviderFromEnv, lazyVault, vaultFromEnv } from './env';
import { VaultError } from './kek';
import { localKekProvider, parseKekFile } from './local-file-kek';
import { createVault } from './vault';

const key = () => Uint8Array.from(randomBytes(32));
const scope = { orgId: 'org_a', purpose: 'connection:conn_1' };

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof VaultError) return error.code;
    throw error;
  }
  throw new Error('Expected a VaultError.');
}

describe('vault envelope encryption (SEC-03)', () => {
  it('round-trips a secret and never contains the plaintext', async () => {
    const vault = createVault(localKekProvider(key()));
    const plaintext = '{"headers":{"Authorization":"Bearer sk_live_secret"}}';
    const sealed = await vault.encrypt(scope, plaintext);
    expect(sealed.startsWith('cv1.')).toBe(true);
    expect(sealed).not.toContain('sk_live_secret');
    expect(Buffer.from(sealed.slice(4), 'base64url').toString('utf8')).not.toContain('sk_live');
    expect(await vault.decrypt(scope, sealed)).toBe(plaintext);
  });

  it('uses a fresh data key and nonce for every value', async () => {
    const vault = createVault(localKekProvider(key()));
    const a = await vault.encrypt(scope, 'same');
    const b = await vault.encrypt(scope, 'same');
    expect(a).not.toBe(b);
  });

  it('refuses a value sealed for another organisation or purpose', async () => {
    const vault = createVault(localKekProvider(key()));
    const sealed = await vault.encrypt(scope, 'secret');
    expect(await codeOf(vault.decrypt({ ...scope, orgId: 'org_b' }, sealed))).toBe(
      'vault_decrypt_failed',
    );
    expect(await codeOf(vault.decrypt({ ...scope, purpose: 'connection:conn_2' }, sealed))).toBe(
      'vault_decrypt_failed',
    );
  });

  it('refuses a value sealed under another key', async () => {
    const sealed = await createVault(localKekProvider(key())).encrypt(scope, 'secret');
    const other = createVault(localKekProvider(key()));
    expect(await codeOf(other.decrypt(scope, sealed))).toBe('vault_decrypt_failed');
  });

  it('refuses tampered and malformed values without echoing them', async () => {
    const vault = createVault(localKekProvider(key()));
    const sealed = await vault.encrypt(scope, 'secret');
    const envelope = JSON.parse(Buffer.from(sealed.slice(4), 'base64url').toString('utf8'));
    const body = Buffer.from(envelope.c, 'base64url');
    body[0] = (body[0] ?? 0) ^ 1;
    envelope.c = body.toString('base64url');
    const tampered = `cv1.${Buffer.from(JSON.stringify(envelope)).toString('base64url')}`;
    expect(await codeOf(vault.decrypt(scope, tampered))).toBe('vault_decrypt_failed');
    for (const bad of ['', 'plain', 'cv1.', 'cv1.e30', `cv2.${sealed.slice(4)}`]) {
      const error = await vault.decrypt(scope, bad).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(VaultError);
      expect((error as Error).message).not.toContain(bad === '' ? 'cv1' : bad);
    }
  });

  it('requires an organisation and a purpose', async () => {
    const vault = createVault(localKekProvider(key()));
    expect(await codeOf(vault.encrypt({ orgId: '', purpose: 'x' }, 'secret'))).toBe(
      'vault_decrypt_failed',
    );
  });
});

describe('local-file KEK provider (ADR 0002)', () => {
  it('binds wrapped keys to the organisation', async () => {
    const kek = localKekProvider(key());
    const dek = Uint8Array.from(randomBytes(32));
    const wrapped = await kek.wrap(dek, { orgId: 'org_a', purpose: 'org-dek' });
    expect(wrapped.provider).toBe('local-file');
    expect(wrapped.keyRef).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(Buffer.from(await kek.unwrap(wrapped, { orgId: 'org_a', purpose: 'org-dek' }))).toEqual(
      Buffer.from(dek),
    );
    expect(await codeOf(kek.unwrap(wrapped, { orgId: 'org_b', purpose: 'org-dek' }))).toBe(
      'vault_decrypt_failed',
    );
    await expect(kek.check()).resolves.toBeUndefined();
  });

  it('reads raw, base64 and hex key files and refuses anything else', () => {
    const raw = randomBytes(32);
    expect(Buffer.from(parseKekFile(raw))).toEqual(raw);
    expect(Buffer.from(parseKekFile(Buffer.from(`${raw.toString('base64')}\n`)))).toEqual(raw);
    expect(Buffer.from(parseKekFile(Buffer.from(raw.toString('hex'))))).toEqual(raw);
    expect(() => parseKekFile(Buffer.from('too short'))).toThrow(VaultError);
    expect(() => localKekProvider(new Uint8Array(16))).toThrow(VaultError);
  });
});

describe('vault configuration from the environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'weir-vault-'));
  const file = join(dir, 'kek');
  writeFileSync(file, randomBytes(32).toString('base64'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('uses the local key file by default', async () => {
    const vault = vaultFromEnv({ WEIR_KEK_LOCAL_FILE: file });
    expect(await vault.decrypt(scope, await vault.encrypt(scope, 'x'))).toBe('x');
  });

  it('refuses a missing file, unknown providers and local files in production', () => {
    const code = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as VaultError).code;
      }
      return 'none';
    };
    expect(code(() => kekProviderFromEnv({}))).toBe('vault_unavailable');
    expect(code(() => kekProviderFromEnv({ WEIR_KEK_LOCAL_FILE: join(dir, 'nope') }))).toBe(
      'vault_unavailable',
    );
    expect(code(() => kekProviderFromEnv({ WEIR_KEK_PROVIDER: 'rot13' }))).toBe(
      'vault_unavailable',
    );
    expect(code(() => kekProviderFromEnv({ WEIR_KEK_PROVIDER: 'aws-kms' }))).toBe(
      'vault_unavailable',
    );
    expect(
      code(() => kekProviderFromEnv({ NODE_ENV: 'production', WEIR_KEK_LOCAL_FILE: file })),
    ).toBe('vault_unavailable');
    expect(
      kekProviderFromEnv({
        NODE_ENV: 'production',
        WEIR_KEK_LOCAL_FILE: file,
        WEIR_KEK_ALLOW_LOCAL_FILE: 'true',
      }).id,
    ).toBe('local-file');
  });

  it('creates a lazy vault on first use and retries after a failure', async () => {
    let env: Record<string, string> = {};
    let calls = 0;
    const vault = lazyVault(() => {
      calls += 1;
      return vaultFromEnv(env);
    });
    expect(calls).toBe(0);
    expect(await codeOf(vault.encrypt(scope, 'x'))).toBe('vault_unavailable');
    env = { WEIR_KEK_LOCAL_FILE: file };
    expect(await vault.decrypt(scope, await vault.encrypt(scope, 'x'))).toBe('x');
    expect(calls).toBe(2);
  });
});

describe('KEK providers from the environment (T3.3, D-116)', () => {
  it('builds aws-kms and vault-transit providers from their settings', () => {
    const arn = 'arn:aws:kms:eu-west-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab';
    const aws = kekProviderFromEnv({
      WEIR_KEK_PROVIDER: 'aws-kms',
      WEIR_KEK_AWS_KEY_ID: arn,
    });
    expect([aws.id, aws.keyRef]).toEqual(['aws-kms', arn]);
    const transit = kekProviderFromEnv({
      WEIR_KEK_PROVIDER: 'vault-transit',
      WEIR_KEK_VAULT_ADDR: 'https://openbao.example:8200',
      WEIR_KEK_VAULT_KEY: 'weir-kek',
      WEIR_KEK_VAULT_TOKEN: 's.token',
    });
    expect([transit.id, transit.keyRef]).toEqual(['vault-transit', 'transit/weir-kek']);
    expect(() =>
      kekProviderFromEnv({
        WEIR_KEK_PROVIDER: 'vault-transit',
        WEIR_KEK_VAULT_ADDR: 'https://x.example',
      }),
    ).toThrow(VaultError);
    expect(() => kekProviderFromEnv({ WEIR_KEK_PROVIDER: 'gcp-kms' })).toThrow('not available yet');
  });

  it('adds the previous KEK as an unwrap-only ring member', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'weir-vault-ring-'));
    try {
      const oldFile = join(dir, 'old');
      const newFile = join(dir, 'new');
      writeFileSync(oldFile, randomBytes(32).toString('base64'));
      writeFileSync(newFile, randomBytes(32).toString('base64'));
      const before = vaultFromEnv({ WEIR_KEK_LOCAL_FILE: oldFile });
      const legacy = await before.encrypt(scope, 'secret');
      const ring = kekProviderFromEnv({
        WEIR_KEK_LOCAL_FILE: newFile,
        WEIR_KEK_PREVIOUS_PROVIDER: 'local-file',
        WEIR_KEK_PREVIOUS_LOCAL_FILE: oldFile,
      });
      expect(ring.keyRef).toBe(kekProviderFromEnv({ WEIR_KEK_LOCAL_FILE: newFile }).keyRef);
      expect(await createVault(ring).decrypt(scope, legacy)).toBe('secret');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
