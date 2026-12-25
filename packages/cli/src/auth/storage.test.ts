import { existsSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT } from '../errors';
import { tempDir } from '../test-helpers';
import { accountFor, EncryptedFileBackend } from './credentials';
import { withLock } from './lock';

describe('encrypted credentials file', () => {
  // Every read and write derives the key with scrypt, which is slow on purpose. A busy two-core CI
  // runner needs more than the default 5 seconds.
  it('round-trips secrets and never writes them in plaintext', { timeout: 30_000 }, async () => {
    const dir = tempDir();
    const store = new EncryptedFileBackend(dir, 'correct horse battery');
    const account = accountFor('default', 'https://api.weir.example.test');
    expect(account).toBe('default@api.weir.example.test');
    await store.set(account, { kind: 'api_key', apiKey: `cdt_${'a'.repeat(40)}` });
    await store.set('other@host', {
      kind: 'oauth',
      accessToken: 'wat_1',
      refreshToken: 'wrt_1',
      accessExpiresAt: '2026-01-01T00:00:00Z',
    });
    const path = join(dir, 'credentials.enc');
    const raw = (await import('node:fs')).readFileSync(path, 'utf8');
    expect(raw).not.toMatch(/cdt_|wat_|wrt_/);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);

    const again = new EncryptedFileBackend(dir, 'correct horse battery');
    expect(await again.get(account)).toEqual({ kind: 'api_key', apiKey: `cdt_${'a'.repeat(40)}` });
    await again.delete(account);
    expect(await again.get(account)).toBeNull();
    await again.delete('other@host');
    expect(existsSync(path)).toBe(false);
  });

  it('refuses a wrong passphrase with exit 3', async () => {
    const dir = tempDir();
    await new EncryptedFileBackend(dir, 'right passphrase').set('a@b', {
      kind: 'api_key',
      apiKey: 'k',
    });
    await expect(
      new EncryptedFileBackend(dir, 'wrong passphrase').get('a@b'),
    ).rejects.toMatchObject({
      exitCode: EXIT.notSignedIn,
    });
  });
});

describe('refresh lock', () => {
  it('runs one holder at a time', async () => {
    const path = join(tempDir(), 'locks', 'a.lock');
    const order: string[] = [];
    let release!: () => void;
    const first = withLock(path, async () => {
      order.push('first start');
      await new Promise<void>((r) => {
        release = r;
      });
      order.push('first end');
    });
    await new Promise((r) => setTimeout(r, 20));
    const second = withLock(
      path,
      async () => {
        order.push('second');
      },
      { sleep: (ms) => new Promise((r) => setTimeout(r, ms / 10)) },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['first start']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first start', 'first end', 'second']);
    expect(existsSync(path)).toBe(false);
  });

  it('breaks a stale lock', async () => {
    const dir = tempDir();
    const path = join(dir, 'stale.lock');
    writeFileSync(path, '1');
    const old = new Date(Date.now() - 60_000);
    utimesSync(path, old, old);
    await expect(withLock(path, async () => 'done')).resolves.toBe('done');
  });

  it('gives up when the lock is held too long', async () => {
    const path = join(tempDir(), 'held.lock');
    writeFileSync(path, '1');
    await expect(
      withLock(path, async () => 'never', {
        timeoutMs: 50,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms / 10)),
      }),
    ).rejects.toMatchObject({ exitCode: EXIT.unavailable });
  });
});
