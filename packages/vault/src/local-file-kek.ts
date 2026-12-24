// The `local-file` KEK provider (ADR 0002 §4): AES-256-GCM with a 32-byte key held in a file outside
// the repository and the data volume, a fresh 12-byte nonce per wrap and the organisation as
// additional authenticated data. For development, tests and single-tenant self-hosting only.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { type KekContext, type KekProvider, VaultError, type WrappedDek } from './kek';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

// Format constant from before the rename to Weir; wrapped data keys depend on it (D-204).
function aad(context: KekContext): Buffer {
  return Buffer.from(`conduit.kek.v1|${context.purpose}|${context.orgId}`, 'utf8');
}

/**
 * Parses key file content: exactly 32 raw bytes, or text holding 32 bytes in base64 or hex
 * (surrounding whitespace ignored), so `openssl rand -base64 32 > kek` works as well as raw bytes.
 */
export function parseKekFile(content: Uint8Array): Uint8Array {
  if (content.byteLength === KEY_BYTES) return Uint8Array.from(content);
  const text = Buffer.from(content).toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Uint8Array.from(Buffer.from(text, 'hex'));
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) {
    const bytes = Buffer.from(text, 'base64');
    if (bytes.byteLength === KEY_BYTES) return Uint8Array.from(bytes);
  }
  throw new VaultError(
    'vault_unavailable',
    'The key file must hold a 32-byte key (raw, base64 or hex).',
  );
}

/** A `local-file` provider over an in-memory 32-byte key (the file's content). */
export function localKekProvider(key: Uint8Array): KekProvider {
  if (key.byteLength !== KEY_BYTES) {
    throw new VaultError('vault_unavailable', 'A local KEK must be 32 bytes.');
  }
  const kek = Buffer.from(key);
  // The fingerprint identifies the key without revealing it (stored with every wrapped DEK).
  const keyRef = `sha256:${createHash('sha256').update(kek).digest('hex').slice(0, 16)}`;

  const provider: KekProvider = {
    id: 'local-file',
    keyRef,
    async wrap(dek: Uint8Array, context: KekContext): Promise<WrappedDek> {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv('aes-256-gcm', kek, nonce);
      cipher.setAAD(aad(context));
      const body = Buffer.concat([cipher.update(dek), cipher.final()]);
      return {
        provider: 'local-file',
        keyRef,
        ciphertext: Uint8Array.from(Buffer.concat([nonce, body, cipher.getAuthTag()])),
      };
    },
    async unwrap(wrapped: WrappedDek, context: KekContext): Promise<Uint8Array> {
      if (wrapped.provider !== 'local-file' || wrapped.keyRef !== keyRef) {
        throw new VaultError(
          'vault_decrypt_failed',
          'The secret was sealed with a key this server does not hold.',
        );
      }
      const data = Buffer.from(wrapped.ciphertext);
      if (data.byteLength < NONCE_BYTES + TAG_BYTES + 1) {
        throw new VaultError('vault_decrypt_failed', 'The wrapped key is malformed.');
      }
      try {
        const decipher = createDecipheriv('aes-256-gcm', kek, data.subarray(0, NONCE_BYTES));
        decipher.setAAD(aad(context));
        decipher.setAuthTag(data.subarray(data.byteLength - TAG_BYTES));
        const body = data.subarray(NONCE_BYTES, data.byteLength - TAG_BYTES);
        return Uint8Array.from(Buffer.concat([decipher.update(body), decipher.final()]));
      } catch (error) {
        throw new VaultError('vault_decrypt_failed', 'The wrapped key could not be opened.', {
          cause: error,
        });
      }
    },
    async check(): Promise<void> {
      const probe = randomBytes(KEY_BYTES);
      const context: KekContext = { orgId: 'org_check', purpose: 'org-dek' };
      const back = await provider.unwrap(await provider.wrap(probe, context), context);
      if (!Buffer.from(back).equals(probe)) {
        throw new VaultError('vault_unavailable', 'The key-encryption key failed its self-check.');
      }
    },
  };
  return provider;
}

/** Reads the key file at `path` (ADR 0002 `WEIR_KEK_LOCAL_FILE`). */
export function localFileKekProvider(path: string): KekProvider {
  let content: Buffer;
  try {
    content = readFileSync(path);
  } catch (error) {
    // The path is configuration, not a secret, but keep it out of the message anyway.
    throw new VaultError('vault_unavailable', 'The key file could not be read.', { cause: error });
  }
  return localKekProvider(parseKekFile(content));
}
