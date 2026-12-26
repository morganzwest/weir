// Profiles: one host plus one workspace each, kept in config.json without secrets (D-347).
// `current` is the profile `weir switch` chose.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CliError, EXIT, usageError } from '../errors';

type CredentialKind = 'oauth' | 'api_key';
export type StorageKind = 'keychain' | 'file';

export interface Profile {
  host: string;
  workspaceId: string | null;
  /** `Organisation / Workspace`, for lists. */
  workspaceLabel: string | null;
  credential: CredentialKind | null;
  storage: StorageKind | null;
  /** When an OAuth session ends and the person must sign in again (ISO 8601). */
  sessionExpiresAt: string | null;
  /** When a stored API key expires (ISO 8601), or null for never. */
  keyExpiresAt: string | null;
}

export interface ConfigFile {
  current: string | null;
  profiles: Record<string, Profile>;
}

/** Shown in help and errors. There is no default host: the CLI contacts only a server it was given. */
export const EXAMPLE_HOST = 'https://api.your-domain.example';
export const DEFAULT_PROFILE = 'default';
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;

export function checkProfileName(name: string): string {
  if (!PROFILE_NAME.test(name)) {
    throw usageError(
      'Profile names use letters, digits, hyphens and underscores, at most 40 characters.',
    );
  }
  return name;
}

/** The host without a trailing slash; https unless it is a loopback address. */
export function normaliseHost(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  } catch {
    throw usageError(`${raw} is not a valid host. Use a URL such as https://api.weir.example.com.`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw usageError('The host must use https (plain http is allowed only for localhost).');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

/** The usage error when no source names a host. */
export const noHost = (): CliError =>
  new CliError(EXIT.usage, 'No Weir server address is set, so nothing was sent.', {
    details: [
      `To sign in, give your server's API address: weir login --host ${EXAMPLE_HOST}`,
      `With WEIR_API_KEY, set WEIR_API_URL=${EXAMPLE_HOST}, or host in weir.config.ts.`,
    ],
  });

export const emptyProfile = (host: string): Profile => ({
  host,
  workspaceId: null,
  workspaceLabel: null,
  credential: null,
  storage: null,
  sessionExpiresAt: null,
  keyExpiresAt: null,
});

export class ProfileStore {
  readonly dir: string;
  readonly #path: string;

  constructor(dir: string) {
    this.dir = dir;
    this.#path = join(dir, 'config.json');
  }

  read(): ConfigFile {
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch {
      return { current: null, profiles: {} };
    }
    try {
      const parsed = JSON.parse(text) as Partial<ConfigFile>;
      return {
        current: typeof parsed.current === 'string' ? parsed.current : null,
        profiles: parsed.profiles && typeof parsed.profiles === 'object' ? parsed.profiles : {},
      };
    } catch {
      throw usageError(`${this.#path} is not valid JSON. Fix it or delete it, then try again.`);
    }
  }

  write(config: ConfigFile): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.#path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    renameSync(temp, this.#path);
  }

  update(change: (config: ConfigFile) => void): ConfigFile {
    const config = this.read();
    change(config);
    this.write(config);
    return config;
  }
}
