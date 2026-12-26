// Account commands: login, logout, whoami, profiles, switch (D-345, D-347).

import { openBrowser, osFamily } from '../auth/browser';
import { accountFor, type SecretBackend, type StoredSecret } from '../auth/credentials';
import { startListener } from '../auth/loopback';
import { type Me, workspaceLabel } from '../auth/me';
import {
  authorizeUrl,
  CLI_SCOPES,
  discover,
  exchangeCode,
  revokeToken,
  type TokenSet,
} from '../auth/oauth';
import { createPkce, createState } from '../auth/pkce';
import { bool, type CommandSpec, str } from '../command';
import { checkProfileName, DEFAULT_PROFILE, EXAMPLE_HOST, type Profile } from '../config/profiles';
import type { Context } from '../context';
import { relativeTime } from '../duration';
import { CliError, EXIT, usageError } from '../errors';
import { ask, readStdin } from '../prompt';
import { versions } from '../version';

const API_KEY = /^cdt_[0-9a-hjkmnp-tv-z]{40}$/;
const WORKSPACE_ID = /^ws_[0-7][0-9a-hjkmnp-tv-z]{25}$/;

const daysLeft = (iso: string | null, now: Date): string => {
  if (!iso) return 'no expiry';
  const days = Math.ceil((Date.parse(iso) - now.getTime()) / 86_400_000);
  return days <= 0 ? 'ended' : `${days} day${days === 1 ? '' : 's'} left`;
};

async function saveProfile(
  ctx: Context,
  name: string,
  host: string,
  me: Me,
  secret: StoredSecret,
  backend: SecretBackend | null,
): Promise<string> {
  if (backend) await backend.set(accountFor(name, host), secret);
  const profile: Profile = {
    host,
    workspaceId: me.workspace.id,
    workspaceLabel: workspaceLabel(me),
    credential: secret.kind,
    storage: backend?.kind ?? null,
    sessionExpiresAt: me.credential.kind === 'oauth' ? me.credential.sessionExpiresAt : null,
    keyExpiresAt: me.credential.kind === 'api_key' ? me.credential.expiresAt : null,
  };
  if (!backend) {
    profile.credential = null;
    profile.storage = null;
  }
  let becameCurrent = false;
  ctx.profiles.update((config) => {
    config.profiles[name] = profile;
    if (config.current === null || !(config.current in config.profiles)) {
      config.current = name;
      becameCurrent = true;
    }
  });
  if (!backend) return 'Not saved (this session lasts for this command only)';
  const where = backend.kind === 'keychain' ? 'the OS keychain' : 'an encrypted file';
  return becameCurrent || ctx.profiles.read().current === name
    ? `Saved to ${where}`
    : `Saved to ${where}. Run weir switch ${name} to use it.`;
}

function printSignedIn(ctx: Context, name: string, me: Me, saved: string): void {
  const { out } = ctx;
  if (out.json) {
    out.printJson(me);
    return;
  }
  out.info(`${out.paintErr('green', '✓')} Signed in`);
  const rows: [string, string][] = [
    ['Profile', name],
    ['Workspace', `${workspaceLabel(me)}  ${me.workspace.id}`],
    ['Role', me.role ?? '–'],
    ['Scopes', me.scopes.join(' ') || '–'],
    ['Saved', saved],
  ];
  for (const [k, v] of rows) out.info(`  ${k.padEnd(10)}  ${v}`);
}

async function loginWithKey(ctx: Context, name: string, host: string, noStore: boolean) {
  const key = (await readStdin(ctx.terminal.stdin)).trim();
  if (!API_KEY.test(key)) throw usageError('stdin does not hold a Weir API key (cdt_…).');
  const session = ctx.sessionFor(host, key, 'api_key', name);
  const me = await session.me();
  const backend = noStore ? null : await ctx.chooseBackend();
  const saved = await saveProfile(ctx, name, host, me, { kind: 'api_key', apiKey: key }, backend);
  printSignedIn(ctx, name, me, saved);
  return EXIT.ok;
}

async function loginWithBrowser(
  ctx: Context,
  name: string,
  host: string,
  options: { workspace?: string; scopes: string[]; noBrowser: boolean; noStore: boolean },
) {
  const { out } = ctx;
  const metadata = await discover(host, ctx.baseFetch);
  const pkce = createPkce();
  const state = createState();
  const listener = await startListener(state, { signal: ctx.signal });
  try {
    const url = authorizeUrl(metadata, {
      redirectUri: listener.redirectUri,
      challenge: pkce.challenge,
      state,
      scopes: options.scopes,
      resource: options.workspace ? `${host}/v1/workspaces/${options.workspace}` : undefined,
      cliVersion: versions().cli,
      os: osFamily(),
    });
    const consoleHost = new URL(metadata.authorization_endpoint).host;
    const opened = options.noBrowser ? false : await openBrowser(url);
    out.info(
      opened
        ? `Opening ${consoleHost} in your browser to sign in.\nIf nothing opened, go to:`
        : 'Open this address in a browser on this machine to sign in:',
    );
    out.info(`  ${url}`);
    out.info('Waiting for you to allow access. Press Ctrl+C to cancel.\n');
    const { code } = await listener.result;
    const tokens: TokenSet = await exchangeCode(
      metadata,
      { code, verifier: pkce.verifier, redirectUri: listener.redirectUri },
      ctx.baseFetch,
      ctx.now(),
    );
    const session = ctx.sessionFor(host, tokens.accessToken, 'oauth', name);
    const me = await session.me();
    const backend = options.noStore ? null : await ctx.chooseBackend();
    if (!backend && !options.noStore) {
      out.info(
        'No keychain and no passphrase, so nothing was saved: set WEIR_CREDENTIALS_PASSPHRASE to keep the session.',
      );
    }
    const saved = await saveProfile(
      ctx,
      name,
      host,
      me,
      {
        kind: 'oauth',
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: tokens.accessExpiresAt,
      },
      backend,
    );
    printSignedIn(ctx, name, me, saved);
    return EXIT.ok;
  } finally {
    listener.close();
  }
}

const login: CommandSpec = {
  path: ['login'],
  group: 'Account',
  summary: 'Sign in through the browser and save a profile.',
  usage:
    'weir login [--profile <name>] [--host <url>] [--workspace <ws_id>] [--no-browser] [--scopes <list>] [--with-key] [--no-store]',
  args: { min: 0, max: 0 },
  options: {
    host: {
      type: 'string',
      value: '<url>',
      description: `Your server's API address, for example ${EXAMPLE_HOST} (default: the profile's, WEIR_API_URL, then weir.config.ts)`,
    },
    workspace: {
      type: 'string',
      value: '<ws_id>',
      description: 'Offer only this workspace on the consent screen',
    },
    device: { type: 'boolean', description: 'Sign in with a device code (not available yet)' },
    'no-browser': { type: 'boolean', description: 'Print the address instead of opening it' },
    scopes: {
      type: 'string',
      value: '<list>',
      description: 'Ask for fewer scopes, for example runs:read,ledger:read',
    },
    'with-key': { type: 'boolean', description: 'Read an API key from stdin and save it instead' },
    'no-store': {
      type: 'boolean',
      description: 'Save nothing; the session lasts for this command',
    },
  },
  async run(ctx, { values }) {
    if (bool(values, 'device')) {
      throw usageError(
        'Device sign-in is not available yet. On a server or in CI, set WEIR_API_KEY to an API key instead.',
      );
    }
    const name = checkProfileName(ctx.flags.profile ?? ctx.env.WEIR_PROFILE ?? DEFAULT_PROFILE);
    const existing = ctx.profiles.read().profiles[name];
    const workspace = str(values, 'workspace');
    if (workspace !== undefined && !WORKSPACE_ID.test(workspace)) {
      throw usageError('--workspace takes a workspace ID (ws_…).');
    }
    const scopesRaw = str(values, 'scopes');
    const scopes = scopesRaw ? scopesRaw.split(/[\s,]+/).filter(Boolean) : [...CLI_SCOPES];
    const unknown = scopes.filter((s) => !(CLI_SCOPES as readonly string[]).includes(s));
    if (unknown.length > 0) {
      throw usageError(`Unknown scope ${unknown.join(', ')}. Scopes: ${CLI_SCOPES.join(', ')}.`);
    }
    const withKey = bool(values, 'with-key');
    if (withKey && ctx.terminal.stdin.isTTY) {
      throw usageError(`Pipe the key in: weir login --host ${EXAMPLE_HOST} --with-key < key.txt`);
    }
    const host = await ctx.chooseHost(str(values, 'host') ?? existing?.host);
    // Signing in again replaces the old session; it is revoked once the new one works.
    const previous = existing ? await previousSession(ctx, name, existing) : null;
    const noStore = bool(values, 'no-store');
    const code = withKey
      ? await loginWithKey(ctx, name, host, noStore)
      : await loginWithBrowser(ctx, name, host, {
          ...(workspace ? { workspace } : {}),
          scopes,
          noBrowser: bool(values, 'no-browser'),
          noStore,
        });
    if (previous) {
      await revokeToken(
        await discover(previous.host, ctx.baseFetch),
        previous.refreshToken,
        ctx.baseFetch,
      ).catch(() => false);
    }
    return code;
  },
};

/** The refresh token of a profile's OAuth session, if it can be read without prompting. */
async function previousSession(
  ctx: Context,
  name: string,
  profile: Profile,
): Promise<{ host: string; refreshToken: string } | null> {
  if (profile.credential !== 'oauth' || !profile.storage) return null;
  try {
    const backend = await ctx.backend(profile.storage);
    const secret = await backend.get(accountFor(name, profile.host));
    return secret?.kind === 'oauth'
      ? { host: profile.host, refreshToken: secret.refreshToken }
      : null;
  } catch {
    return null;
  }
}

/**
 * Revokes the profile's OAuth session on the server (API keys are only forgotten) and deletes the
 * stored secret. Returns a sentence for the person.
 */
async function endSession(
  ctx: Context,
  name: string,
  profile: Profile,
  quiet = false,
): Promise<string> {
  if (!profile.storage) return `Profile "${name}" was not signed in.`;
  let backend: SecretBackend;
  try {
    backend = await ctx.backend(profile.storage);
  } catch (error) {
    if (!quiet) ctx.out.info(error instanceof Error ? error.message : String(error));
    return `Profile "${name}" is signed out on this machine.`;
  }
  const account = accountFor(name, profile.host);
  const secret = await backend.get(account);
  let revoked = false;
  if (secret?.kind === 'oauth') {
    try {
      revoked = await revokeToken(
        await discover(profile.host, ctx.baseFetch),
        secret.refreshToken,
        ctx.baseFetch,
      );
    } catch {
      revoked = false;
    }
    if (!revoked && !quiet) {
      ctx.out.info('Could not reach Weir to revoke the session; it ends when it expires.');
    }
  }
  await backend.delete(account);
  ctx.profiles.update((config) => {
    const p = config.profiles[name];
    if (p) {
      p.credential = null;
      p.storage = null;
      p.sessionExpiresAt = null;
      p.keyExpiresAt = null;
    }
  });
  const where = backend.kind === 'keychain' ? 'the OS keychain' : 'the encrypted file';
  return revoked
    ? `Revoked the session for ${profile.workspaceLabel ?? name} and removed it from ${where}.`
    : `Removed the credential for ${profile.workspaceLabel ?? name} from ${where}.`;
}

const logout: CommandSpec = {
  path: ['logout'],
  group: 'Account',
  summary: 'Revoke the session on the server and delete the stored tokens.',
  usage: 'weir logout [--profile <name>] [--all]',
  args: { min: 0, max: 0 },
  options: { all: { type: 'boolean', description: 'Sign out of every profile' } },
  async run(ctx, { values }) {
    const config = ctx.profiles.read();
    const names = bool(values, 'all') ? Object.keys(config.profiles) : [await ctx.profileName()];
    if (names.length === 0) {
      ctx.out.info('No profiles to sign out of.');
      return EXIT.ok;
    }
    for (const name of names) {
      const profile = config.profiles[name];
      if (!profile) throw new CliError(EXIT.notFound, `There is no profile "${name}".`);
      ctx.out.info(await endSession(ctx, name, profile));
    }
    if (!bool(values, 'all')) {
      ctx.out.info('The profile is kept without a credential. Run weir login to sign in again.');
    }
    return EXIT.ok;
  },
};

const whoami: CommandSpec = {
  path: ['whoami'],
  group: 'Account',
  summary: 'Show who and where the current credential acts as.',
  usage: 'weir whoami [--json]',
  args: { min: 0, max: 0 },
  async run(ctx) {
    const session = await ctx.session();
    const me = await session.me();
    const { out } = ctx;
    if (out.json) {
      out.printJson(me);
      return EXIT.ok;
    }
    const now = ctx.now();
    const credential =
      me.credential.kind === 'oauth'
        ? `OAuth (${me.credential.client}), session ends ${relativeTime(me.credential.sessionExpiresAt, now)}`
        : `API key "${me.credential.name}" (${me.credential.prefix}…${session.profileName ? '' : ', from WEIR_API_KEY'}), ${
            me.credential.expiresAt
              ? `expires ${relativeTime(me.credential.expiresAt, now)}`
              : 'never expires'
          }`;
    const rows: [string, string][] = [];
    if (session.profileName) rows.push(['Profile', session.profileName]);
    rows.push(['Credential', credential]);
    if (me.person) rows.push(['Person', `${me.person.name} · ${me.role ?? 'no role'}`]);
    rows.push(['Workspace', `${workspaceLabel(me)}  ${me.workspace.id}`]);
    rows.push(['Host', new URL(session.host).host]);
    rows.push(['Scopes', me.scopes.join(' ') || '–']);
    for (const [k, v] of rows) out.line(`${k.padEnd(11)}  ${v}`);
    return EXIT.ok;
  },
};

const profiles: CommandSpec = {
  path: ['profiles'],
  group: 'Account',
  summary: 'List profiles.',
  usage: 'weir profiles [--json]',
  args: { min: 0, max: 0 },
  async run(ctx) {
    const config = ctx.profiles.read();
    const { out } = ctx;
    if (out.json) {
      out.printJson(config);
      return EXIT.ok;
    }
    const names = Object.keys(config.profiles).sort();
    if (names.length === 0) {
      out.info('No profiles yet. Run weir login to sign in.');
      return EXIT.ok;
    }
    const now = ctx.now();
    out.table(
      ['', 'NAME', 'WORKSPACE', 'HOST', 'CREDENTIAL', 'SESSION'],
      names.map((name) => {
        const p = config.profiles[name] as Profile;
        return [
          name === config.current ? '*' : ' ',
          name,
          p.workspaceLabel ?? '–',
          new URL(p.host).host,
          p.credential === 'oauth'
            ? 'OAuth'
            : p.credential === 'api_key'
              ? 'API key'
              : 'signed out',
          p.credential === null
            ? '–'
            : daysLeft(p.credential === 'oauth' ? p.sessionExpiresAt : p.keyExpiresAt, now),
        ];
      }),
    );
    return EXIT.ok;
  },
};

const profilesRm: CommandSpec = {
  path: ['profiles', 'rm'],
  group: 'Account',
  summary: 'Revoke and delete a profile.',
  usage: 'weir profiles rm <name>',
  args: { min: 1, max: 1 },
  async run(ctx, { positionals }) {
    const name = checkProfileName(positionals[0] as string);
    const profile = ctx.profiles.read().profiles[name];
    if (!profile) throw new CliError(EXIT.notFound, `There is no profile "${name}".`);
    if (profile.credential) ctx.out.info(await endSession(ctx, name, profile));
    ctx.profiles.update((config) => {
      delete config.profiles[name];
      if (config.current === name) config.current = null;
    });
    ctx.out.info(`Deleted profile "${name}".`);
    return EXIT.ok;
  },
};

const switchProfile: CommandSpec = {
  path: ['switch'],
  group: 'Account',
  summary: 'Make another profile the current one. Without a name, pick from a list.',
  usage: 'weir switch [<profile>]',
  args: { min: 0, max: 1 },
  async run(ctx, { positionals }) {
    const config = ctx.profiles.read();
    const names = Object.keys(config.profiles).sort();
    let name = positionals[0];
    if (name === undefined) {
      if (names.length === 0) throw new CliError(EXIT.notFound, 'No profiles yet. Run weir login.');
      if (!ctx.interactive) throw usageError('Name the profile: weir switch <profile>.');
      for (const [i, n] of names.entries()) {
        ctx.out.info(`  ${i + 1}. ${n}  ${config.profiles[n]?.workspaceLabel ?? ''}`);
      }
      const answer = await ask(ctx.terminal, 'Profile number: ');
      name = names[Number(answer.trim()) - 1];
      if (!name) throw usageError('That is not one of the numbers listed.');
    }
    const profile = config.profiles[checkProfileName(name)];
    if (!profile) {
      throw new CliError(
        EXIT.notFound,
        `There is no profile "${name}". Run weir profiles to list them.`,
      );
    }
    ctx.profiles.update((c) => {
      c.current = name as string;
    });
    ctx.out.info(
      `Now using "${name}"${profile.workspaceLabel ? `: ${profile.workspaceLabel}` : ''}.`,
    );
    return EXIT.ok;
  },
};

export const accountCommands: CommandSpec[] = [
  login,
  logout,
  whoami,
  profiles,
  profilesRm,
  switchProfile,
];
