// What every command gets: output, the terminal, the clock, the profile store and the session
// (credential resolution, D-347 precedence):
//
//   1. WEIR_API_KEY (with WEIR_API_URL, else `host` in weir.config.ts): never refreshes, the key
//      decides the workspace.
//   2. --profile on the command line.
//   3. WEIR_PROFILE.
//   4. `profile` in the nearest weir.config.ts.
//   5. The current profile set by `weir switch`.
//
// There is no default host. A session's host is one the person gave, and is known before a key is
// read or anything is sent.

import { join } from 'node:path';
import { WeirClient } from '@weirlabs/sdk';
import {
  accountFor,
  EncryptedFileBackend,
  keychainBackend,
  type SecretBackend,
  type StoredSecret,
} from './auth/credentials';
import { withLock } from './auth/lock';
import { fetchMe, type Me } from './auth/me';
import { discover, refreshTokens, sessionEnded } from './auth/oauth';
import { configDir } from './config/paths';
import {
  checkProfileName,
  DEFAULT_PROFILE,
  EXAMPLE_HOST,
  noHost,
  normaliseHost,
  type Profile,
  ProfileStore,
  type StorageKind,
} from './config/profiles';
import { loadProject, type Project } from './config/project';
import { CliError, EXIT } from './errors';
import type { Env, Output } from './output';
import { ask, askHidden, type Terminal } from './prompt';
import { userAgent } from './version';

export interface GlobalFlags {
  json: boolean;
  profile: string | undefined;
  noColor: boolean;
  noInput: boolean;
  yes: boolean;
  quiet: boolean;
  verbose: boolean;
}

export interface ContextOptions {
  out: Output;
  env: Env;
  cwd: string;
  terminal: Terminal;
  flags: GlobalFlags;
  signal: AbortSignal;
  fetch?: typeof fetch;
  now?: () => Date;
  /** Tests replace the keychain. */
  keychain?: () => Promise<SecretBackend | null>;
}

/** A credential ready to use. */
export interface Session {
  host: string;
  /** The profile, or null for WEIR_API_KEY. */
  profileName: string | null;
  kind: 'oauth' | 'api_key';
  /** fetch that adds the credential, the User-Agent and --verbose logging. */
  fetch: typeof fetch;
  client: WeirClient;
  me(): Promise<Me>;
}

/** ID-shaped path segments, replaced by `{id}` in --verbose lines. */
const ID_SEGMENT = /^[a-z]{2,4}_[0-9a-hjkmnp-tv-z]{26}$/;

export function routeTemplate(url: URL): string {
  return url.pathname
    .split('/')
    .map((segment) => (ID_SEGMENT.test(segment) ? '{id}' : segment))
    .join('/');
}

export class Context {
  readonly out: Output;
  readonly env: Env;
  readonly cwd: string;
  readonly terminal: Terminal;
  readonly flags: GlobalFlags;
  readonly signal: AbortSignal;
  readonly baseFetch: typeof fetch;
  readonly now: () => Date;
  readonly profiles: ProfileStore;
  readonly #keychain: () => Promise<SecretBackend | null>;
  #project: Promise<Project | null> | undefined;
  #session: Promise<Session> | undefined;
  #passphrase: string | undefined;

  constructor(options: ContextOptions) {
    this.out = options.out;
    this.env = options.env;
    this.cwd = options.cwd;
    this.terminal = options.terminal;
    this.flags = options.flags;
    this.signal = options.signal;
    this.baseFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? (() => new Date());
    this.profiles = new ProfileStore(configDir(options.env));
    this.#keychain = options.keychain ?? keychainBackend;
  }

  get interactive(): boolean {
    return this.terminal.interactive;
  }

  /** The weir.config.ts project, loaded once. */
  project(): Promise<Project | null> {
    this.#project ??= loadProject(this.cwd);
    return this.#project;
  }

  /** The profile a command acts as, by precedence 2 to 5 (no API key). */
  async profileName(): Promise<string> {
    if (this.flags.profile) return checkProfileName(this.flags.profile);
    if (this.env.WEIR_PROFILE) return checkProfileName(this.env.WEIR_PROFILE);
    const project = await this.project();
    if (project?.config.profile) return checkProfileName(project.config.profile);
    return this.profiles.read().current ?? DEFAULT_PROFILE;
  }

  /**
   * The API host: `given` (--host, or a saved profile's), WEIR_API_URL, then weir.config.ts. With
   * none of them, asks in a terminal and otherwise stops.
   */
  async chooseHost(given?: string): Promise<string> {
    let host = given ?? (this.env.WEIR_API_URL || (await this.project())?.config.host);
    if (!host && given === undefined && this.interactive) {
      host = await ask(this.terminal, `Your Weir server's API address, such as ${EXAMPLE_HOST}: `);
    }
    if (!host?.trim()) throw noHost();
    return normaliseHost(host.trim());
  }

  // -------------------------------------------------------------------------------------------
  // Secret storage

  /** The passphrase for credentials.enc: WEIR_CREDENTIALS_PASSPHRASE, else a prompt. */
  async passphrase(purpose: 'unlock' | 'create'): Promise<string | null> {
    if (this.#passphrase !== undefined) return this.#passphrase;
    const fromEnv = this.env.WEIR_CREDENTIALS_PASSPHRASE;
    if (fromEnv) {
      this.#passphrase = fromEnv;
      return fromEnv;
    }
    if (!this.interactive) return null;
    const value = await askHidden(
      this.terminal,
      purpose === 'create'
        ? 'No keychain here. Choose a passphrase to encrypt your credentials: '
        : 'Passphrase for your saved credentials: ',
    );
    if (value.length < 8)
      throw new CliError(EXIT.usage, 'Use a passphrase of at least 8 characters.');
    this.#passphrase = value;
    return value;
  }

  /** The backend a profile's secret is kept in. */
  async backend(kind: StorageKind): Promise<SecretBackend> {
    if (kind === 'keychain') {
      const keychain = await this.#keychain();
      if (!keychain) {
        throw new CliError(
          EXIT.notSignedIn,
          'The OS keychain is not available, so the saved session cannot be read. Run weir login again.',
        );
      }
      return keychain;
    }
    const passphrase = await this.passphrase('unlock');
    if (passphrase === null) {
      throw new CliError(
        EXIT.notSignedIn,
        'Your credentials are in an encrypted file. Set WEIR_CREDENTIALS_PASSPHRASE, or run the command in a terminal to type the passphrase.',
      );
    }
    return new EncryptedFileBackend(this.profiles.dir, passphrase);
  }

  /** Where a new secret goes: the keychain, else the encrypted file, else nowhere (null). */
  async chooseBackend(): Promise<SecretBackend | null> {
    const keychain = await this.#keychain();
    if (keychain) return keychain;
    const passphrase = await this.passphrase('create');
    return passphrase === null ? null : new EncryptedFileBackend(this.profiles.dir, passphrase);
  }

  // -------------------------------------------------------------------------------------------
  // Sessions

  /** The host of the session this command started, if it did; never starts one. */
  async startedHost(): Promise<string | undefined> {
    return (await this.#session?.catch(() => undefined))?.host;
  }

  session(): Promise<Session> {
    this.#session ??= this.#resolveSession();
    return this.#session;
  }

  /** A fetch that sends `token()` as the bearer credential, with the User-Agent and logging. */
  authedFetch(token: () => Promise<string>): typeof fetch {
    const base = this.baseFetch;
    const out = this.out;
    const agent = userAgent();
    return async (input, init = {}) => {
      const request = input instanceof Request ? input : null;
      const url = new URL(request ? request.url : input.toString());
      const headers = new Headers(init.headers ?? request?.headers);
      headers.set('authorization', `Bearer ${await token()}`);
      headers.set('user-agent', agent);
      const method = init.method ?? request?.method ?? 'GET';
      const started = performance.now();
      const response = await base(request ? new Request(request, { ...init, headers }) : url, {
        ...init,
        headers,
      });
      if (out.verbose) {
        const ms = Math.round(performance.now() - started);
        const trace =
          response.headers.get('x-trace-id') ??
          response.headers.get('traceparent')?.split('-')[1] ??
          null;
        out.debug(
          `${method} ${routeTemplate(url)} ${response.status} ${ms} ms${trace ? ` trace ${trace}` : ''}`,
        );
      }
      return response;
    };
  }

  /** A client and fetch for a raw token (login, before a profile is saved). */
  sessionFor(
    host: string,
    token: string,
    kind: 'oauth' | 'api_key',
    profileName: string | null,
  ): Session {
    const authed = this.authedFetch(async () => token);
    return this.#makeSession(host, authed, kind, profileName);
  }

  #makeSession(
    host: string,
    authed: typeof fetch,
    kind: 'oauth' | 'api_key',
    profileName: string | null,
  ): Session {
    let me: Promise<Me> | undefined;
    return {
      host,
      profileName,
      kind,
      fetch: authed,
      // The fetch adds the real credential; the SDK's own header is replaced.
      client: new WeirClient({ apiKey: 'weir-cli', baseUrl: host, fetch: authed }),
      me: () => {
        me ??= fetchMe(host, authed);
        return me;
      },
    };
  }

  async #resolveSession(): Promise<Session> {
    const apiKey = this.env.WEIR_API_KEY;
    if (apiKey) {
      const host = await this.chooseHost();
      return this.sessionFor(host, apiKey.trim(), 'api_key', null);
    }
    const name = await this.profileName();
    const profile = this.profiles.read().profiles[name];
    if (!profile?.credential || !profile.storage) {
      throw new CliError(
        EXIT.notSignedIn,
        profile
          ? `Profile "${name}" is not signed in. Run weir login${name === DEFAULT_PROFILE ? '' : ` --profile ${name}`}.`
          : name === DEFAULT_PROFILE
            ? `Not signed in. Run weir login --host ${EXAMPLE_HOST} with your server's address, or set WEIR_API_KEY and WEIR_API_URL.`
            : `There is no profile "${name}". Run weir login --profile ${name}, or weir profiles to list them.`,
      );
    }
    if (profile.sessionExpiresAt && Date.parse(profile.sessionExpiresAt) <= this.now().getTime()) {
      throw sessionEnded(name);
    }
    const backend = await this.backend(profile.storage);
    const account = accountFor(name, profile.host);
    const secret = await backend.get(account);
    if (!secret) {
      throw new CliError(
        EXIT.notSignedIn,
        `No saved credential for profile "${name}". Run weir login${name === DEFAULT_PROFILE ? '' : ` --profile ${name}`}.`,
      );
    }
    if (secret.kind === 'api_key') {
      return this.sessionFor(profile.host, secret.apiKey, 'api_key', name);
    }
    const token = () => this.#accessToken(name, profile, backend, account);
    return this.#makeSession(profile.host, this.authedFetch(token), 'oauth', name);
  }

  /** A valid access token, refreshed under the lock when it has less than a minute left. */
  async #accessToken(
    name: string,
    profile: Profile,
    backend: SecretBackend,
    account: string,
  ): Promise<string> {
    const fresh = (s: StoredSecret | null) =>
      s?.kind === 'oauth' && Date.parse(s.accessExpiresAt) - this.now().getTime() > 60_000;
    const current = await backend.get(account);
    if (current?.kind === 'oauth' && fresh(current)) return current.accessToken;
    const lockPath = join(
      this.profiles.dir,
      'locks',
      `${account.replace(/[^A-Za-z0-9@._-]/g, '_')}.lock`,
    );
    return withLock(lockPath, async () => {
      // Another process may have refreshed while this one waited.
      const latest = await backend.get(account);
      if (latest?.kind !== 'oauth') throw sessionEnded(name);
      if (fresh(latest)) return latest.accessToken;
      const metadata = await discover(profile.host, this.baseFetch);
      const tokens = await refreshTokens(
        metadata,
        latest.refreshToken,
        name,
        this.baseFetch,
        this.now(),
      );
      await backend.set(account, {
        kind: 'oauth',
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: tokens.accessExpiresAt,
      });
      return tokens.accessToken;
    });
  }

  /** Stops flows commands when weir.config.ts names another workspace (exit 4). */
  async assertProjectWorkspace(project: Project, session: Session): Promise<Me> {
    const me = await session.me();
    if (me.workspace.id !== project.config.workspace) {
      const who = session.profileName ? `Profile "${session.profileName}"` : 'WEIR_API_KEY';
      throw new CliError(
        EXIT.notAllowed,
        `${project.configPath} is for workspace ${project.config.workspace}, but ${who} is signed in to ${me.workspace.id} (${me.workspace.name}).`,
        {
          details: [
            'Use a profile for that workspace with --profile, or set profile in weir.config.ts.',
          ],
        },
      );
    }
    return me;
  }
}
