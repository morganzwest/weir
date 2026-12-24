// Where secrets live (D-347): the OS keychain through @napi-rs/keyring when it
// installed and works, else credentials.enc (AES-256-GCM, mode 0600) with a key derived by scrypt
// from a passphrase, else nowhere (`--no-store`). Never plaintext. One item per profile: service
// `weir-cli`, account `{profile}@{host}`.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StorageKind } from '../config/profiles';
import { CliError, EXIT } from '../errors';

/** What is stored for a profile. */
export type StoredSecret =
  | {
      kind: 'oauth';
      refreshToken: string;
      accessToken: string;
      /** ISO 8601; the access token is cached so every command does not rotate the refresh token. */
      accessExpiresAt: string;
    }
  | { kind: 'api_key'; apiKey: string };

export interface SecretBackend {
  readonly kind: StorageKind;
  get(account: string): Promise<StoredSecret | null>;
  set(account: string, secret: StoredSecret): Promise<void>;
  delete(account: string): Promise<void>;
}

const KEYCHAIN_SERVICE = 'weir-cli';

export const accountFor = (profile: string, host: string): string =>
  `${profile}@${new URL(host).host}`;

function parseSecret(text: string | null | undefined): StoredSecret | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as StoredSecret;
    return value && (value.kind === 'oauth' || value.kind === 'api_key') ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// OS keychain

interface KeyringEntry {
  setPassword(password: string): void;
  getPassword(): string | null | undefined;
  deletePassword?(): boolean | undefined;
  deleteCredential?(): boolean | undefined;
}
interface KeyringModule {
  Entry: new (service: string, account: string) => KeyringEntry;
}

const KEYRING_MODULE = '@napi-rs/keyring';

/** The keychain backend, or null when @napi-rs/keyring is missing or the OS has no keychain. */
export async function keychainBackend(): Promise<SecretBackend | null> {
  let mod: KeyringModule;
  try {
    mod = (await import(KEYRING_MODULE)) as KeyringModule;
  } catch {
    return null;
  }
  const entry = (account: string) => new mod.Entry(KEYCHAIN_SERVICE, account);
  try {
    // Probe: a headless Linux box without libsecret fails here.
    const probe = entry('weir-cli-probe');
    probe.setPassword('probe');
    probe.deletePassword?.() ?? probe.deleteCredential?.();
  } catch {
    return null;
  }
  return {
    kind: 'keychain',
    async get(account) {
      try {
        return parseSecret(entry(account).getPassword());
      } catch {
        return null;
      }
    },
    async set(account, secret) {
      entry(account).setPassword(JSON.stringify(secret));
    },
    async delete(account) {
      try {
        const e = entry(account);
        e.deletePassword?.() ?? e.deleteCredential?.();
      } catch {
        // Already gone.
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Encrypted file

interface EncryptedFile {
  v: 1;
  kdf: { name: 'scrypt'; salt: string; N: number; r: number; p: number };
  iv: string;
  tag: string;
  data: string;
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 1 } as const;

/** credentials.enc: every profile's secrets in one AES-256-GCM blob. */
export class EncryptedFileBackend implements SecretBackend {
  readonly kind = 'file' as const;
  readonly #path: string;
  readonly #dir: string;
  readonly #passphrase: string;

  constructor(dir: string, passphrase: string) {
    this.#dir = dir;
    this.#path = join(dir, 'credentials.enc');
    this.#passphrase = passphrase;
  }

  #key(salt: Buffer): Buffer {
    return scryptSync(this.#passphrase, salt, 32, { ...SCRYPT, maxmem: 64 * 1024 * 1024 });
  }

  #load(): Record<string, StoredSecret> {
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch {
      return {};
    }
    try {
      const file = JSON.parse(text) as EncryptedFile;
      const key = this.#key(Buffer.from(file.kdf.salt, 'base64'));
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(file.data, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      return JSON.parse(plain) as Record<string, StoredSecret>;
    } catch {
      throw new CliError(
        EXIT.notSignedIn,
        'Could not decrypt credentials.enc. Check the passphrase (WEIR_CREDENTIALS_PASSPHRASE).',
      );
    }
  }

  #save(entries: Record<string, StoredSecret>): void {
    if (Object.keys(entries).length === 0) {
      try {
        unlinkSync(this.#path);
      } catch {
        // Nothing to remove.
      }
      return;
    }
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key(salt), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(entries), 'utf8'), cipher.final()]);
    const file: EncryptedFile = {
      v: 1,
      kdf: { name: 'scrypt', salt: salt.toString('base64'), ...SCRYPT },
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const temp = `${this.#path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(file), { mode: 0o600 });
    renameSync(temp, this.#path);
  }

  async get(account: string): Promise<StoredSecret | null> {
    return this.#load()[account] ?? null;
  }

  async set(account: string, secret: StoredSecret): Promise<void> {
    const entries = this.#load();
    entries[account] = secret;
    this.#save(entries);
  }

  async delete(account: string): Promise<void> {
    const entries = this.#load();
    if (!(account in entries)) return;
    delete entries[account];
    this.#save(entries);
  }
}
