// Test doubles: captured output streams, an in-memory keychain and a main() runner.

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { SecretBackend, StoredSecret } from './auth/credentials';
import { main } from './main';

export class Capture {
  text = '';
  isTTY = false;
  write(chunk: string): boolean {
    this.text += chunk;
    return true;
  }
}

export function memoryKeychain(): SecretBackend & { entries: Map<string, StoredSecret> } {
  const entries = new Map<string, StoredSecret>();
  return {
    kind: 'keychain',
    entries,
    async get(account) {
      return entries.get(account) ?? null;
    },
    async set(account, secret) {
      entries.set(account, secret);
    },
    async delete(account) {
      entries.delete(account);
    },
  };
}

export const tempDir = (prefix = 'weir-cli-test-') => mkdtempSync(join(tmpdir(), prefix));

export async function runCli(
  argv: string[],
  options: {
    env?: Record<string, string | undefined>;
    cwd?: string;
    fetch?: typeof fetch;
    keychain?: SecretBackend | null;
    now?: () => Date;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new Capture();
  const stderr = new Capture() as Capture & NodeJS.WritableStream;
  const stdin = new PassThrough();
  stdin.end();
  const dir = tempDir();
  const keychain = options.keychain === undefined ? memoryKeychain() : options.keychain;
  const code = await main(argv, {
    stdout,
    stderr,
    stdin,
    env: { WEIR_CONFIG_DIR: dir, ...options.env },
    cwd: options.cwd ?? dir,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    keychain: async () => keychain,
  });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/** A fetch that answers from a route table: `GET /v1/me` → handler. */
export function fakeFetch(
  routes: Record<
    string,
    (request: { url: URL; init: RequestInit; headers: Headers }) => Response | Promise<Response>
  >,
): typeof fetch & { calls: { method: string; path: string; authorization: string | null }[] } {
  const calls: { method: string; path: string; authorization: string | null }[] = [];
  const impl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    calls.push({ method, path: url.pathname, authorization: headers.get('authorization') });
    const handler = routes[`${method} ${url.pathname}`];
    if (!handler) {
      return Response.json(
        {
          type: 'about:blank',
          title: 'Not Found',
          status: 404,
          detail: `No route ${method} ${url.pathname}`,
        },
        { status: 404 },
      );
    }
    return handler({ url, init, headers });
  }) as typeof fetch & { calls: typeof calls };
  impl.calls = calls;
  return impl;
}

export const ME = {
  credential: {
    kind: 'oauth',
    client: 'Weir CLI',
    grantId: 'ogr_01jc3wq8m4d2tt9e6h0k7v5xyz',
    sessionExpiresAt: '2027-03-01T00:00:00.000Z',
  },
  person: { id: 'usr_01jc3wq8m4d2tt9e6h0k7v5xyz', name: 'Sam Example', email: 'sam@example.com' },
  role: 'builder',
  organisation: { id: 'org_01jc3wq8m4d2tt9e6h0k7v5xyz', name: 'Acme Stays', slug: 'acme' },
  workspace: { id: 'ws_01jc3wq8m4d2tt9e6h0k7v5xyz', name: 'Operations' },
  scopes: ['runs:read', 'flows:read'],
} as const;
