// Which server the CLI talks to: it must be named, and there is no default.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { accountFor } from './auth/credentials';
import { emptyProfile, ProfileStore } from './config/profiles';
import { EXIT } from './errors';
import { main } from './main';
import { Capture, fakeFetch, ME, memoryKeychain, tempDir } from './test-helpers';

const KEY = `cdt_${'0'.repeat(40)}`;
const KEY_ME = {
  ...ME,
  credential: { kind: 'api_key', name: 'CI', prefix: 'cdt_000', expiresAt: null },
};

/** A machine: its config folder, keychain and working folder, and a server that records hosts. */
function machine() {
  const dir = tempDir();
  const cwd = tempDir();
  const keychain = memoryKeychain();
  const hosts: string[] = [];
  const routes = fakeFetch({ 'GET /v1/me': () => Response.json(KEY_ME) });
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    hosts.push(new URL(input instanceof Request ? input.url : input.toString()).origin);
    return routes(input, init);
  }) as typeof globalThis.fetch;
  const store = new ProfileStore(dir);
  return {
    cwd,
    keychain,
    store,
    hosts,
    project(host?: string) {
      const line = host ? `host: "${host}", ` : '';
      writeFileSync(
        join(cwd, 'weir.config.ts'),
        `export default { ${line}workspace: "${ME.workspace.id}" };\n`,
      );
    },
    async signedIn(host: string) {
      store.write({
        current: 'default',
        profiles: {
          default: { ...emptyProfile(host), credential: 'oauth', storage: 'keychain' },
        },
      });
      await keychain.set(accountFor('default', host), {
        kind: 'oauth',
        accessToken: 'wat_old',
        refreshToken: 'wrt_old',
        accessExpiresAt: '2099-01-01T00:00:00Z',
      });
    },
    async run(
      argv: string[],
      options: { env?: Record<string, string>; stdin?: string; answer?: string } = {},
    ) {
      const stdin = Object.assign(new PassThrough(), { isTTY: options.answer !== undefined });
      const typed = new PassThrough();
      const captured = new Capture();
      let answered = options.answer === undefined;
      typed.on('data', (chunk: Buffer) => {
        captured.write(chunk.toString('utf8'));
        if (!answered && captured.text.includes('API address, such as')) {
          answered = true;
          stdin.write(`${options.answer}\n`);
        }
      });
      const stderr = Object.assign(typed, { isTTY: options.answer !== undefined });
      if (options.answer === undefined) stdin.end(options.stdin ?? '');
      const stdout = new Capture();
      const code = await main(argv, {
        stdout,
        stderr,
        stdin,
        env: { WEIR_CONFIG_DIR: dir, ...options.env },
        cwd,
        fetch,
        keychain: async () => keychain,
      });
      return { code, stdout: stdout.text, stderr: captured.text, stdin };
    },
  };
}

describe('no host anywhere', () => {
  it('stops weir login with a usage error and sends nothing', async () => {
    const m = machine();
    const r = await m.run(['login', '--no-browser']);
    expect(r.code).toBe(EXIT.usage);
    expect(r.stderr).toMatch(/--host https:\/\/api\.your-domain\.example/);
    expect(r.stderr).toMatch(/WEIR_API_URL/);
    expect(m.hosts).toEqual([]);
  });

  it('stops weir login --with-key before reading the key', async () => {
    const m = machine();
    const r = await m.run(['login', '--with-key'], { stdin: KEY });
    expect(r.code).toBe(EXIT.usage);
    expect(r.stdin.read()?.toString()).toBe(KEY);
    expect(m.hosts).toEqual([]);
    expect(m.keychain.entries.size).toBe(0);
  });

  it.each([{}, { WEIR_API_URL: '' }])(
    'stops a command with WEIR_API_KEY only (%o)',
    async (env) => {
      const m = machine();
      m.project();
      const r = await m.run(['whoami'], { env: { WEIR_API_KEY: KEY, ...env } });
      expect(r.code).toBe(EXIT.usage);
      expect(r.stderr).toMatch(/WEIR_API_URL/);
      expect(r.stderr).not.toContain(KEY);
      expect(m.hosts).toEqual([]);
    },
  );

  it('treats an empty --host as missing, not as a reason to use another source', async () => {
    const m = machine();
    const r = await m.run(['login', '--host', '', '--with-key'], {
      stdin: KEY,
      env: { WEIR_API_URL: 'https://api.env.test' },
    });
    expect(r.code).toBe(EXIT.usage);
    expect(m.hosts).toEqual([]);
  });

  it('asks for it in a terminal', async () => {
    const m = machine();
    const r = await m.run(['whoami'], { env: { WEIR_API_KEY: KEY }, answer: 'api.typed.test' });
    expect(r.code).toBe(0);
    expect(m.hosts).toEqual(['https://api.typed.test']);
  });

  it('asks weir login for it in a terminal, and refuses an empty answer', async () => {
    const typed = machine();
    await typed.run(['login', '--no-browser'], { answer: 'https://api.typed.test' });
    expect(typed.hosts).toEqual(['https://api.typed.test']);

    const empty = machine();
    const r = await empty.run(['login', '--no-browser'], { answer: '' });
    expect(r.code).toBe(EXIT.usage);
    expect(empty.hosts).toEqual([]);
  });
});

describe('where the host comes from', () => {
  const env = { WEIR_API_URL: 'https://api.env.test' };

  it('goes --host, the saved profile, WEIR_API_URL, weir.config.ts for weir login', async () => {
    const m = machine();
    const login = async (argv: string[] = [], vars: Record<string, string> = {}) => {
      m.hosts.length = 0;
      const r = await m.run(['login', '--with-key', ...argv], { stdin: KEY, env: vars });
      expect(r.code).toBe(0);
      return m.hosts;
    };
    m.project('https://api.project.test');
    expect(await login()).toEqual(['https://api.project.test']);
    m.store.write({ current: null, profiles: {} });
    expect(await login([], env)).toEqual(['https://api.env.test']);
    m.store.write({
      current: 'default',
      profiles: { default: emptyProfile('https://api.saved.test') },
    });
    expect(await login([], env)).toEqual(['https://api.saved.test']);
    expect(await login(['--host', 'https://api.flag.test'], env)).toEqual([
      'https://api.flag.test',
    ]);
    expect(m.store.read().profiles.default?.host).toBe('https://api.flag.test');
  });

  it('keeps using the host of a profile saved by an earlier version', async () => {
    const m = machine();
    await m.signedIn('https://api.saved.test');
    const r = await m.run(['whoami'], { env });
    expect(r.code).toBe(0);
    expect(m.hosts).toEqual(['https://api.saved.test']);
  });

  it('goes WEIR_API_URL, weir.config.ts for WEIR_API_KEY', async () => {
    const m = machine();
    m.project('https://api.project.test');
    await m.run(['whoami'], { env: { WEIR_API_KEY: KEY } });
    await m.run(['whoami'], { env: { WEIR_API_KEY: KEY, ...env } });
    expect(m.hosts).toEqual(['https://api.project.test', 'https://api.env.test']);
  });

  it('writes the host into the config weir init generates', async () => {
    const m = machine();
    const r = await m.run(['init'], { env: { WEIR_API_KEY: KEY, ...env } });
    expect(r.code).toBe(0);
    expect(readFileSync(join(m.cwd, 'weir.config.ts'), 'utf8')).toContain(
      'host: "https://api.env.test",',
    );
  });
});
