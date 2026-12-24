// The vault (SEC-03, golden rule 6): `encrypt` and `decrypt` for secrets at rest (connection
// credentials, provider keys, webhook secrets). Envelope encryption with AES-256-GCM, per ADR 0002:
//
//   cv2 (T3.3, D-116): one data key (DEK) per organisation and version, kept wrapped by the
//       KekProvider in a DataKeyStore. A sealed value is `cv2.` + base64url JSON `{ v, n, c }`:
//       the DEK version, a 12-byte nonce and the ciphertext with its tag. AAD binds the value to
//       `conduit.vault.v2|{orgId}|{purpose}|{version}`. Unwrapped DEKs are cached briefly, so a
//       remote KMS sees one call per organisation per cache period, not one per secret.
//   cv1 (T2.5, D-106): one DEK per value, wrapped inside the value. Still read, never written by a
//       vault with a key store; `reseal` moves a value to cv2.
//
// Deleting an organisation's data keys makes every secret of that organisation unreadable,
// backups included (crypto-shredding, ADR 0002).

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DataKeyStore, StoredDataKey } from './data-keys';
import {
  KEK_PROVIDER_IDS,
  type KekContext,
  type KekProvider,
  type KekProviderId,
  VaultError,
  type WrappedDek,
} from './kek';
import { wrappedBy } from './keyring';

/** Which secret a sealed value is: bound into the ciphertext, so values cannot be swapped. */
export interface SecretScope {
  orgId: string;
  /** What the secret is for, for example `connection:conn_…` or `provider:openai`. */
  purpose: string;
}

export interface Vault {
  /** Seals `plaintext` for `scope`. The result is opaque text, safe to store and log the length of. */
  encrypt(scope: SecretScope, plaintext: string): Promise<string>;
  /** Opens a value sealed for exactly `scope`. Throws VaultError otherwise. */
  decrypt(scope: SecretScope, sealed: string): Promise<string>;
}

/** Key management on top of {@link Vault}. Needs a DataKeyStore. */
export interface VaultKeys {
  /**
   * Starts a new data key version for the organisation (D-116). New values use it; values sealed
   * with older versions still open, and `reseal` moves them. Returns the new version.
   */
  rotateDataKey(orgId: string): Promise<number>;
  /**
   * Re-wraps every data key version of the organisation that a previous KEK wrapped with the
   * current KEK (KEK rotation or provider change). Returns how many versions it re-wrapped.
   */
  rewrapDataKeys(orgId: string): Promise<number>;
  /** Opens `sealed` and seals it again with the organisation's active data key. */
  reseal(scope: SecretScope, sealed: string): Promise<string>;
  /** True when `sealed` is not under the organisation's active data key (cv1 or a retired version). */
  needsReseal(scope: SecretScope, sealed: string): Promise<boolean>;
  /** Readiness: a round trip through the KEK (no tenant data). */
  check(): Promise<void>;
}

export type ManagedVault = Vault & VaultKeys;

export interface VaultOptions {
  /** Per-organisation data keys (cv2). Without it the vault seals cv1 values (tests and tools). */
  keys?: DataKeyStore;
  /** How long an unwrapped data key stays in memory. Default 5 minutes; 0 disables the cache. */
  cacheTtlMs?: number;
  /** Most unwrapped data keys kept at once. Default 1,000. */
  cacheMaxEntries?: number;
  /** Clock for the cache (milliseconds). Defaults to the system clock. */
  now?: () => number;
}

const DEK_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** Sealed text above this is refused before parsing (a secret config is a few KB at most). */
const MAX_SEALED_LENGTH = 64 * 1024;
const MAX_PURPOSE_LENGTH = 200;
const MAX_VERSION = 1_000_000;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const DEFAULT_CACHE_MAX = 1000;

interface EnvelopeV1 {
  /** KEK provider and key that wrapped the DEK. */
  p: KekProviderId;
  k: string;
  kv?: string;
  /** Wrapped DEK, nonce and ciphertext with the GCM tag appended, base64url. */
  w: string;
  n: string;
  c: string;
}

interface EnvelopeV2 {
  /** Data key version of the organisation. */
  v: number;
  n: string;
  c: string;
}

type Envelope = { format: 'cv1'; e: EnvelopeV1 } | { format: 'cv2'; e: EnvelopeV2 };

const KEK_CONTEXT = (orgId: string): KekContext => ({ orgId, purpose: 'org-dek' });

// The AAD prefixes are format constants from before the rename to Weir: changing them would make
// every sealed value unreadable (D-204).
const aadV1 = (scope: SecretScope) =>
  Buffer.from(`conduit.vault.v1|${scope.orgId}|${scope.purpose}`, 'utf8');
const aadV2 = (scope: SecretScope, version: number) =>
  Buffer.from(`conduit.vault.v2|${scope.orgId}|${scope.purpose}|${version}`, 'utf8');

function assertScope(scope: SecretScope): void {
  if (scope.orgId === '' || scope.purpose === '' || scope.purpose.length > MAX_PURPOSE_LENGTH) {
    throw new VaultError('vault_decrypt_failed', 'A secret needs an organisation and a purpose.');
  }
}

function assertOrg(orgId: string): void {
  if (orgId === '')
    throw new VaultError('vault_decrypt_failed', 'A data key needs an organisation.');
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const malformed = () => new VaultError('vault_decrypt_failed', 'The sealed value is malformed.');
const text = (value: unknown): value is string => typeof value === 'string' && value !== '';

function decodeEnvelope(sealed: string): Envelope {
  if (sealed.length > MAX_SEALED_LENGTH) throw malformed();
  const format = sealed.startsWith('cv1.') ? 'cv1' : sealed.startsWith('cv2.') ? 'cv2' : null;
  if (!format) throw malformed();
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(sealed.slice(4), 'base64url').toString('utf8'));
  } catch {
    throw malformed();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw malformed();
  const e = parsed as Record<string, unknown>;
  if (format === 'cv1') {
    if (
      !(KEK_PROVIDER_IDS as readonly unknown[]).includes(e.p) ||
      !text(e.k) ||
      !text(e.w) ||
      !text(e.n) ||
      !text(e.c) ||
      (e.kv !== undefined && !text(e.kv))
    ) {
      throw malformed();
    }
    return { format, e: e as unknown as EnvelopeV1 };
  }
  if (
    typeof e.v !== 'number' ||
    !Number.isInteger(e.v) ||
    e.v < 1 ||
    e.v > MAX_VERSION ||
    !text(e.n) ||
    !text(e.c)
  ) {
    throw malformed();
  }
  return { format, e: { v: e.v, n: e.n, c: e.c } };
}

function seal(dek: Uint8Array, aad: Buffer, plaintext: string): { n: string; c: string } {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dek, nonce);
  cipher.setAAD(aad);
  const body = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return { n: b64(nonce), c: b64(body) };
}

function open(dek: Uint8Array, aad: Buffer, n: string, c: string): string {
  const nonce = Buffer.from(n, 'base64url');
  const data = Buffer.from(c, 'base64url');
  if (dek.byteLength !== DEK_BYTES || nonce.byteLength !== NONCE_BYTES) throw malformed();
  if (data.byteLength < TAG_BYTES) throw malformed();
  try {
    const decipher = createDecipheriv('aes-256-gcm', dek, nonce);
    decipher.setAAD(aad);
    decipher.setAuthTag(data.subarray(data.byteLength - TAG_BYTES));
    return Buffer.concat([
      decipher.update(data.subarray(0, data.byteLength - TAG_BYTES)),
      decipher.final(),
    ]).toString('utf8');
  } catch (error) {
    throw new VaultError('vault_decrypt_failed', 'The sealed value could not be opened.', {
      cause: error,
    });
  }
}

const encodeV1 = (envelope: EnvelopeV1) =>
  `cv1.${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')}`;
const encodeV2 = (envelope: EnvelopeV2) =>
  `cv2.${Buffer.from(JSON.stringify(envelope), 'utf8').toString('base64url')}`;

interface CachedKey {
  dek: Buffer;
  expires: number;
}

/**
 * A vault whose data keys are wrapped by `kek` (a single provider or a `kekKeyring`). With
 * `options.keys` it seals cv2 values under per-organisation data keys; without, cv1 values with a
 * data key per value.
 */
export function createVault(kek: KekProvider, options: VaultOptions = {}): ManagedVault {
  const store = options.keys;
  const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxEntries = options.cacheMaxEntries ?? DEFAULT_CACHE_MAX;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CachedKey>();

  const cacheKey = (orgId: string, version: number) => `${orgId}\u0000${version}`;

  function forget(key: string): void {
    const entry = cache.get(key);
    if (entry) {
      entry.dek.fill(0);
      cache.delete(key);
    }
  }

  function remember(orgId: string, version: number, dek: Buffer): void {
    if (ttl <= 0) return;
    const key = cacheKey(orgId, version);
    forget(key);
    while (cache.size >= maxEntries) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      forget(oldest.value);
    }
    cache.set(key, { dek: Buffer.from(dek), expires: now() + ttl });
  }

  function cached(orgId: string, version: number): Buffer | null {
    const key = cacheKey(orgId, version);
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expires <= now()) {
      forget(key);
      return null;
    }
    return Buffer.from(entry.dek);
  }

  function requireStore(): DataKeyStore {
    if (!store) {
      throw new VaultError('vault_unavailable', 'Per-organisation data keys need a key store.');
    }
    return store;
  }

  async function unwrapStored(orgId: string, key: StoredDataKey): Promise<Buffer> {
    const hit = cached(orgId, key.version);
    if (hit) return hit;
    const dek = Buffer.from(await kek.unwrap(key.wrapped, KEK_CONTEXT(orgId)));
    if (dek.byteLength !== DEK_BYTES) {
      dek.fill(0);
      throw new VaultError('vault_decrypt_failed', 'The data key is malformed.');
    }
    remember(orgId, key.version, dek);
    return dek;
  }

  /** The active data key, created on first use. */
  async function activeKey(orgId: string): Promise<{ version: number; dek: Buffer }> {
    const keys = requireStore();
    let key = await keys.active(orgId);
    if (!key) {
      const fresh = randomBytes(DEK_BYTES);
      try {
        const wrapped = await kek.wrap(fresh, KEK_CONTEXT(orgId));
        key = await keys.createFirst(orgId, wrapped);
      } finally {
        fresh.fill(0);
      }
    }
    return { version: key.version, dek: await unwrapStored(orgId, key) };
  }

  async function encryptV1(scope: SecretScope, plaintext: string): Promise<string> {
    const dek = randomBytes(DEK_BYTES);
    try {
      const body = seal(dek, aadV1(scope), plaintext);
      const wrapped = await kek.wrap(dek, KEK_CONTEXT(scope.orgId));
      return encodeV1({
        p: wrapped.provider,
        k: wrapped.keyRef,
        ...(wrapped.keyVersion === undefined ? {} : { kv: wrapped.keyVersion }),
        w: b64(wrapped.ciphertext),
        ...body,
      });
    } finally {
      dek.fill(0);
    }
  }

  async function encryptV2(scope: SecretScope, plaintext: string): Promise<string> {
    const { version, dek } = await activeKey(scope.orgId);
    try {
      return encodeV2({ v: version, ...seal(dek, aadV2(scope, version), plaintext) });
    } finally {
      dek.fill(0);
    }
  }

  async function decryptEnvelope(scope: SecretScope, envelope: Envelope): Promise<string> {
    if (envelope.format === 'cv1') {
      const { e } = envelope;
      const wrapped: WrappedDek = {
        provider: e.p,
        keyRef: e.k,
        ...(e.kv === undefined ? {} : { keyVersion: e.kv }),
        ciphertext: Uint8Array.from(Buffer.from(e.w, 'base64url')),
      };
      const dek = Buffer.from(await kek.unwrap(wrapped, KEK_CONTEXT(scope.orgId)));
      try {
        return open(dek, aadV1(scope), e.n, e.c);
      } finally {
        dek.fill(0);
      }
    }
    const { e } = envelope;
    const key = await requireStore().get(scope.orgId, e.v);
    if (!key) {
      throw new VaultError(
        'vault_decrypt_failed',
        'The data key this secret was sealed with no longer exists.',
      );
    }
    const dek = await unwrapStored(scope.orgId, key);
    try {
      return open(dek, aadV2(scope, e.v), e.n, e.c);
    } finally {
      dek.fill(0);
    }
  }

  return {
    async encrypt(scope, plaintext) {
      assertScope(scope);
      return store ? encryptV2(scope, plaintext) : encryptV1(scope, plaintext);
    },

    async decrypt(scope, sealed) {
      assertScope(scope);
      return decryptEnvelope(scope, decodeEnvelope(sealed));
    },

    async rotateDataKey(orgId) {
      assertOrg(orgId);
      const keys = requireStore();
      const fresh = randomBytes(DEK_BYTES);
      try {
        const wrapped = await kek.wrap(fresh, KEK_CONTEXT(orgId));
        const created = await keys.rotate(orgId, wrapped);
        remember(orgId, created.version, fresh);
        return created.version;
      } finally {
        fresh.fill(0);
      }
    },

    async rewrapDataKeys(orgId) {
      assertOrg(orgId);
      const keys = requireStore();
      let count = 0;
      for (const key of await keys.list(orgId)) {
        if (wrappedBy(kek, key.wrapped)) continue;
        const dek = Buffer.from(await kek.unwrap(key.wrapped, KEK_CONTEXT(orgId)));
        try {
          const wrapped = await kek.wrap(dek, KEK_CONTEXT(orgId));
          const changed = await keys.rewrap(orgId, key.version, wrapped, {
            provider: key.wrapped.provider,
            keyRef: key.wrapped.keyRef,
          });
          if (changed) count += 1;
        } finally {
          dek.fill(0);
        }
      }
      return count;
    },

    async reseal(scope, sealed) {
      assertScope(scope);
      const plaintext = await decryptEnvelope(scope, decodeEnvelope(sealed));
      return encryptV2(scope, plaintext);
    },

    async needsReseal(scope, sealed) {
      assertScope(scope);
      const envelope = decodeEnvelope(sealed);
      if (envelope.format === 'cv1') return true;
      const active = await requireStore().active(scope.orgId);
      return active === null || active.version !== envelope.e.v;
    },

    check: () => kek.check(),
  };
}
