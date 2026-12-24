// The `vault-transit` KEK provider (ADR 0002 §4; D-116): the generic, open-source option. Data
// keys are wrapped by the transit secrets engine of OpenBao or HashiCorp Vault, which any cloud or
// an on-premises host can run, with the organisation bound as associated data (the key must be an
// AEAD type such as `aes256-gcm96`, the default). Plain HTTPS: no SDK.
//
//   POST {addr}/v1/{mount}/encrypt/{key}  { plaintext, associated_data }  -> data.ciphertext
//   POST {addr}/v1/{mount}/decrypt/{key}  { ciphertext, associated_data } -> data.plaintext
//
// Transit key versions rotate inside the engine (`vault:v<N>:` in each ciphertext); old versions
// keep decrypting, so rotation there needs no re-wrap. The token comes from a value or a file
// that an agent renews (read on every call).

import { readFileSync } from 'node:fs';
import { type KekContext, type KekProvider, VaultError, type WrappedDek } from './kek';

export interface VaultTransitKekOptions {
  /** Server address, `https://…` (plain `http` only for localhost). WEIR_KEK_VAULT_ADDR. */
  address: string;
  /** Transit mount path, default `transit`. WEIR_KEK_VAULT_MOUNT. */
  mount?: string;
  /** Transit key name. WEIR_KEK_VAULT_KEY. */
  key: string;
  /** A token, or a function returning one (read from a file on every call). */
  token: string | (() => string);
  /** Enterprise or OpenBao namespace, sent as X-Vault-Namespace. WEIR_KEK_VAULT_NAMESPACE. */
  namespace?: string;
  /** For tests. Defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Per request, default 10 s. */
  timeoutMs?: number;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const MOUNT = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/;
const CIPHERTEXT = /^vault:v(\d{1,9}):[A-Za-z0-9+/=]+$/;

/** Reads a token file (an agent may renew it at any time). */
export function tokenFromFile(path: string): () => string {
  return () => {
    try {
      return readFileSync(path, 'utf8').trim();
    } catch (error) {
      throw new VaultError('vault_unavailable', 'The transit token file could not be read.', {
        cause: error,
      });
    }
  };
}

function parseAddress(address: string): string {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new VaultError('vault_unavailable', 'WEIR_KEK_VAULT_ADDR is not a URL.');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new VaultError('vault_unavailable', 'WEIR_KEK_VAULT_ADDR must use https.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new VaultError('vault_unavailable', 'WEIR_KEK_VAULT_ADDR must be a plain base URL.');
  }
  return url.toString().replace(/\/+$/, '');
}

// Format constant from before the rename to Weir; wrapped data keys depend on it (D-204).
const associatedData = (context: KekContext) =>
  Buffer.from(`conduit.kek.v1|${context.purpose}|${context.orgId}`, 'utf8').toString('base64');

/** A `vault-transit` provider for one transit key. */
export function vaultTransitKekProvider(options: VaultTransitKekOptions): KekProvider {
  const base = parseAddress(options.address);
  const mount = (options.mount ?? 'transit').replace(/^\/+|\/+$/g, '');
  if (!MOUNT.test(mount) || mount.split('/').some((part) => part === '..' || part === '.')) {
    throw new VaultError('vault_unavailable', 'WEIR_KEK_VAULT_MOUNT is not a valid mount path.');
  }
  if (!NAME.test(options.key)) {
    throw new VaultError('vault_unavailable', 'WEIR_KEK_VAULT_KEY is not a valid key name.');
  }
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  // The address is deployment detail; the reference names the key wherever the engine runs.
  const keyRef = `${mount}/${options.key}`;
  const token = () => (typeof options.token === 'string' ? options.token : options.token());

  async function call(
    operation: 'encrypt' | 'decrypt',
    body: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const secret = token();
    if (!secret) throw new VaultError('vault_unavailable', 'No transit token is configured.');
    let response: Response;
    try {
      response = await send(`${base}/v1/${mount}/${operation}/${options.key}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-vault-token': secret,
          ...(options.namespace ? { 'x-vault-namespace': options.namespace } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw new VaultError('vault_unavailable', 'The transit server could not be reached.', {
        cause: error,
      });
    }
    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      // 400 on decrypt means the ciphertext or associated data is wrong; anything else (403 bad
      // token, 5xx, sealed server) means the key is not usable now. Error texts are not passed on.
      if (operation === 'decrypt' && response.status === 400) {
        throw new VaultError('vault_decrypt_failed', 'The wrapped key could not be opened.');
      }
      throw new VaultError(
        'vault_unavailable',
        `The transit server refused the request (${response.status}).`,
      );
    }
    const data =
      parsed && typeof parsed === 'object' && 'data' in parsed
        ? (parsed as { data: unknown }).data
        : null;
    if (!data || typeof data !== 'object') {
      throw new VaultError('vault_unavailable', 'The transit server answered without data.');
    }
    return data as Record<string, unknown>;
  }

  const provider: KekProvider = {
    id: 'vault-transit',
    keyRef,
    async wrap(dek: Uint8Array, context: KekContext): Promise<WrappedDek> {
      const data = await call('encrypt', {
        plaintext: Buffer.from(dek).toString('base64'),
        associated_data: associatedData(context),
      });
      const ciphertext = data.ciphertext;
      const match = typeof ciphertext === 'string' ? CIPHERTEXT.exec(ciphertext) : null;
      if (!match || typeof ciphertext !== 'string') {
        throw new VaultError('vault_unavailable', 'The transit server returned no ciphertext.');
      }
      return {
        provider: 'vault-transit',
        keyRef,
        keyVersion: match[1] as string,
        ciphertext: Uint8Array.from(Buffer.from(ciphertext, 'utf8')),
      };
    },
    async unwrap(wrapped: WrappedDek, context: KekContext): Promise<Uint8Array> {
      if (wrapped.provider !== 'vault-transit' || wrapped.keyRef !== keyRef) {
        throw new VaultError(
          'vault_decrypt_failed',
          'The secret was sealed with a key this server does not hold.',
        );
      }
      const ciphertext = Buffer.from(wrapped.ciphertext).toString('utf8');
      if (!CIPHERTEXT.test(ciphertext)) {
        throw new VaultError('vault_decrypt_failed', 'The wrapped key is malformed.');
      }
      const data = await call('decrypt', {
        ciphertext,
        associated_data: associatedData(context),
      });
      const plaintext =
        typeof data.plaintext === 'string' ? Buffer.from(data.plaintext, 'base64') : null;
      if (plaintext?.byteLength !== 32) {
        throw new VaultError('vault_decrypt_failed', 'The wrapped key is malformed.');
      }
      return Uint8Array.from(plaintext);
    },
    async check(): Promise<void> {
      const probe = new Uint8Array(32);
      globalThis.crypto.getRandomValues(probe);
      const context: KekContext = { orgId: 'org_check', purpose: 'org-dek' };
      const back = await provider.unwrap(await provider.wrap(probe, context), context);
      if (Buffer.compare(Buffer.from(back), Buffer.from(probe)) !== 0) {
        throw new VaultError('vault_unavailable', 'The key-encryption key failed its self-check.');
      }
    },
  };
  return provider;
}
