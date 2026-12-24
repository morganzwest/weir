// Smoke run of the demo traffic generator (infra/demo/traffic.mjs, T4.6, D-136) against a stand-in
// api on a local port: every delivery must be one the real endpoints accept (a valid signed web
// chat body, or a valid POST /v1/events body with the workspace's key), the mix must cover the
// prototype's kinds, and refused credentials must stop the run with exit code 1.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishEventBodySchema, webchatInboundSchema } from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '../channels/signature';
import {
  newTrafficKey,
  parseTrafficKey,
  sealTrafficCredentials,
  type TrafficCredentials,
} from './traffic-credentials';

const GENERATOR = join(import.meta.dirname, '..', '..', '..', '..', 'infra', 'demo', 'traffic.mjs');

const credentials: TrafficCredentials = {
  version: 1,
  orgSlug: 'nqg',
  workspaces: {
    arvel: {
      workspaceId: 'ws_arvel',
      apiKeyId: 'key_arvel',
      apiKey: 'cdt_arvel_secret',
      webchat: { slug: 'website-chat', secret: 'whsec_arvel' },
    },
    ndk: {
      workspaceId: 'ws_ndk',
      apiKeyId: 'key_ndk',
      apiKey: 'cdt_ndk_secret',
      webchat: { slug: 'website-chat', secret: 'whsec_ndk' },
    },
    ngn: { workspaceId: 'ws_ngn', apiKeyId: 'key_ngn', apiKey: 'cdt_ngn_secret', webchat: null },
  },
};

interface Received {
  path: string;
  ok: boolean;
  name?: string;
  workspace?: string;
  idempotencyKey?: string;
}

function read(request: IncomingMessage): Promise<string> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
  });
}

/** Checks a delivery the way the api would (signature or key, then the body schema). */
function check(path: string, headers: IncomingMessage['headers'], body: string): Received {
  const hook = /^\/v1\/hooks\/(ws_[a-z]+)\/website-chat$/.exec(path);
  if (hook) {
    const workspace = Object.values(credentials.workspaces).find((w) => w.workspaceId === hook[1]);
    const secret = workspace?.webchat?.secret;
    const header = headers['weir-signature'];
    const verdict = secret
      ? verifyWebhookSignature({
          secret,
          header: typeof header === 'string' ? header : undefined,
          body,
          now: new Date(),
        })
      : { ok: false };
    const parsed = webchatInboundSchema.safeParse(JSON.parse(body));
    return {
      path,
      ok: verdict.ok && parsed.success,
      name: 'guest.message.received',
      ...(hook[1] ? { workspace: hook[1] } : {}),
    };
  }
  if (path === '/v1/events') {
    const token = (headers.authorization ?? '').replace(/^Bearer /, '');
    const workspace = Object.values(credentials.workspaces).find((w) => w.apiKey === token);
    const parsed = publishEventBodySchema.safeParse(JSON.parse(body));
    const key = headers['idempotency-key'];
    return {
      path,
      ok: workspace !== undefined && parsed.success,
      ...(parsed.success ? { name: parsed.data.name } : {}),
      ...(workspace ? { workspace: workspace.workspaceId } : {}),
      ...(typeof key === 'string' ? { idempotencyKey: key } : {}),
    };
  }
  return { path, ok: false };
}

function run(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [GENERATOR, ...args], { stdio: 'pipe' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('close', (code) => done({ code, stdout, stderr }));
  });
}

describe('demo traffic generator (smoke)', { timeout: 30_000 }, () => {
  let server: Server;
  let apiUrl: string;
  let dir: string;
  let file: string;
  let keyFile: string;
  let refuse = false;
  const received: Received[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'weir-traffic-'));
    file = join(dir, 'demo-traffic.json');
    keyFile = join(dir, 'demo-traffic.key');
    const keyText = newTrafficKey();
    writeFileSync(keyFile, keyText);
    const key = parseTrafficKey(keyText);
    if (!key) throw new Error('no key');
    // The seed's sealed form (D-140): no secret in the file at rest.
    writeFileSync(file, sealTrafficCredentials(credentials, key));
    server = createServer(async (request, response) => {
      const body = await read(request);
      if (refuse) {
        response.writeHead(401, { 'content-type': 'application/problem+json' });
        response.end(JSON.stringify({ title: 'Unauthorized', status: 401 }));
        return;
      }
      const result = check(request.url ?? '', request.headers, body);
      received.push(result);
      response.writeHead(result.ok ? 202 : 422, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result.ok ? { eventId: `evt_${received.length}` } : {}));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    apiUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  });

  it('posts a valid, signed mix of guest messages and events', async () => {
    const result = await run([
      '--credentials',
      file,
      '--key-file',
      keyFile,
      '--api-url',
      apiUrl,
      '--rate',
      '600',
      '--count',
      '60',
      '--seed',
      '3',
      '--json',
    ]);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(received).toHaveLength(60);
    expect(received.filter((r) => !r.ok)).toEqual([]);
    const kinds = new Set(received.map((r) => `${r.workspace} ${r.name}`));
    expect([...kinds].sort()).toEqual(
      expect.arrayContaining([
        'ws_arvel guest.message.received',
        'ws_arvel pms.booking.created',
        'ws_ndk guest.message.received',
        'ws_ngn ngn.client.request.received',
      ]),
    );
    // Bookings carry the PMS idempotency key, so a resend is caught as a duplicate.
    for (const r of received.filter((x) => x.name === 'pms.booking.created')) {
      expect(r.idempotencyKey).toMatch(/^pms:AA-\d{5}$/);
    }
    const lines = result.stdout.trim().split('\n');
    const summary = JSON.parse(lines.at(-1) ?? '{}') as { sent: number; failed: boolean };
    expect(summary).toMatchObject({ sent: 60, failed: false });
    // No guest words, names or secrets in the output.
    for (const forbidden of ['whsec_', 'cdt_', 'Amelia', 'heating', 'refund of']) {
      expect(result.stdout).not.toContain(forbidden);
    }
  });

  it('stops with exit code 1 when the api refuses the credentials', async () => {
    refuse = true;
    try {
      const result = await run([
        '--credentials',
        file,
        '--key-file',
        keyFile,
        '--api-url',
        apiUrl,
        '--rate',
        '600',
      ]);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('refused the credentials');
    } finally {
      refuse = false;
    }
  });

  it('explains how to get credentials when the file is missing, and dry-runs without them', async () => {
    const missing = await run(['--credentials', join(dir, 'nope.json'), '--count', '1']);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('pnpm db:seed -- --traffic');
    // A plaintext file (before D-140) or another key is refused, never sent with.
    const plain = join(dir, 'plain.json');
    writeFileSync(plain, JSON.stringify(credentials));
    const unsealed = await run(['--credentials', plain, '--key-file', keyFile, '--count', '1']);
    expect(unsealed.code).toBe(1);
    expect(unsealed.stderr).toContain('pnpm db:seed -- --traffic');
    const otherKey = join(dir, 'other.key');
    writeFileSync(otherKey, newTrafficKey());
    const wrong = await run(['--credentials', file, '--key-file', otherKey, '--count', '1']);
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain('does not open');
    const noKey = await run(['--credentials', file, '--key-file', join(dir, 'nope.key')]);
    expect(noKey.code).toBe(1);
    expect(noKey.stderr).toContain('No demo traffic key');
    for (const r of [unsealed, wrong, noKey]) expect(r.stderr).not.toContain('cdt_');
    const dry = await run(['--dry-run', '--count', '5', '--rate', '600', '--json']);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout.trim().split('\n').at(-1) ?? '{}')).toMatchObject({ sent: 5 });
  });
});
