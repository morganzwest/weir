// `pnpm db:seed [-- --demo-stub <https base URL>]`: seeds the reference tenant (D-102, D-111) into
// the database in DATABASE_URL (the repository root .env is loaded when present). Safe to run again.
//
//   SEED_OWNER_EMAIL     owner's email (default morgan.west@nqg.example)
//   SEED_OWNER_PASSWORD  owner's password (required when NODE_ENV=production; dev default below)
//   WEIR_KEK_LOCAL_FILE  key that seals connection credentials; outside production the dev key
//                        infra/compose/secrets/dev-kek is created and used when unset (D-111)
//
//   WEIR_MODEL_PROVIDERS=fake  connects Anthropic, OpenAI and Google (the sample agents' providers)
//                        with fixed demo keys for the fake adapters (D-126); refused in production
//                        unless WEIR_ALLOW_FAKE_MODELS=true. With live providers nothing is
//                        connected: connect real keys in Settings > Model providers.
//
// --demo-stub adds the Phase 2 demo: a "Demo stub" connection to that base URL and the flows in
// infra/demo/phase-2/flows/*.json ($DEMO_STUB_CONNECTION_ID and $DEMO_STUB_BASE_URL are filled in).
//
// --traffic keeps the demo traffic generator's credentials (infra/demo/traffic.mjs, D-136) in
// infra/compose/secrets/demo-traffic.json (gitignored, 0600), sealed with AES-256-GCM under the
// key file infra/compose/secrets/demo-traffic.key (created when missing, 0600, D-140): a "Demo
// traffic" API key per workspace and the web chat signing secrets. Refused in production unless
// WEIR_ALLOW_DEMO_TRAFFIC=true. --traffic-file <path> and --traffic-key-file <path> move them.
// No secret is ever printed (golden rule 6).

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { hashPassword, symmetricEncrypt } from '@weir/auth/password';
import { closeDatabase } from '@weir/db';
import { isWeirError, type ProviderId, ValidationFailed } from '@weir/schemas';
import type { ProviderKeyTesters } from '../src/providers/manage';
import { secretsVaultFromEnv } from '../src/providers/vault';
import { type DemoFlowFile, seedReferenceTenant } from '../src/seed/reference-tenant';
import {
  newTrafficKey,
  openTrafficCredentials,
  parseTrafficKey,
  sealTrafficCredentials,
} from '../src/seed/traffic-credentials';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const DEV_PASSWORD = 'weir-demo-password';
const KNOWLEDGE_FIXTURES = join(root, 'packages', 'knowledge', 'fixtures');
const DEV_KEK = join(root, 'infra', 'compose', 'secrets', 'dev-kek');
const TRAFFIC_FILE = join(root, 'infra', 'compose', 'secrets', 'demo-traffic.json');
const TRAFFIC_KEY_FILE = join(root, 'infra', 'compose', 'secrets', 'demo-traffic.key');

const say = (line: string) => process.stdout.write(`${line}\n`);

/** Outside production, the shared dev key (mounted read-only into the engine container, so 0644). */
function ensureDevKek(): void {
  if (process.env.WEIR_KEK_LOCAL_FILE?.trim()) return;
  if (process.env.NODE_ENV === 'production') return;
  mkdirSync(dirname(DEV_KEK), { recursive: true });
  try {
    writeFileSync(DEV_KEK, `${randomBytes(32).toString('base64')}\n`, { flag: 'wx', mode: 0o644 });
    say(`Created the dev key ${DEV_KEK}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  process.env.WEIR_KEK_LOCAL_FILE = DEV_KEK;
}

/**
 * D-126: with the fake model providers, the sample agents' providers are connected with fixed demo
 * keys. The fake adapters accept any key (the seed cannot import them, D-45), so the test call is
 * a no-op here too; the keys are still sealed and stored by the provider service.
 */
const FAKE_KEYS: Record<'anthropic' | 'openai' | 'google', string> = {
  anthropic: 'sk-ant-api03-weir-demo-fake-key-00000000000000007f3a',
  openai: 'sk-proj-weir-demo-fake-key-0000000000000000000000002c9d',
  google: 'AIzaSyWeirDemoFakeKey0000000000000e41b',
};

function fakeProviders():
  | { keys: Partial<Record<ProviderId, string>>; keyTesters: ProviderKeyTesters }
  | undefined {
  if (process.env.WEIR_MODEL_PROVIDERS?.trim() !== 'fake') return undefined;
  if (process.env.NODE_ENV === 'production' && process.env.WEIR_ALLOW_FAKE_MODELS !== 'true') {
    throw new Error('WEIR_MODEL_PROVIDERS=fake is not allowed in production.');
  }
  const accept = { testKey: async () => {} };
  const keyTesters: ProviderKeyTesters = {
    anthropic: accept,
    openai: accept,
    google: accept,
    mistral: accept,
    azure: accept,
  };
  const used = ['anthropic', 'openai', 'google'] as const;
  return {
    // Shaped like each provider's keys, so Settings > Model providers shows familiar hints.
    keys: Object.fromEntries(used.map((p) => [p, FAKE_KEYS[p]])),
    keyTesters,
  };
}

function demoFlows(baseUrl: string): (connectionId: string) => DemoFlowFile[] {
  const dir = join(root, 'infra', 'demo', 'phase-2', 'flows');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return (connectionId) =>
    files.map((name) => {
      const text = readFileSync(join(dir, name), 'utf8')
        .replaceAll('$DEMO_STUB_CONNECTION_ID', connectionId)
        .replaceAll('$DEMO_STUB_BASE_URL', baseUrl.replace(/\/$/, ''));
      return JSON.parse(text) as DemoFlowFile;
    });
}

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    'demo-stub': { type: 'string' },
    traffic: { type: 'boolean', default: false },
    'traffic-file': { type: 'string' },
    'traffic-key-file': { type: 'string' },
  },
  strict: true,
});
const demoStub = values['demo-stub'];
const trafficFile = values['traffic-file']
  ? resolve(values['traffic-file'])
  : values.traffic
    ? TRAFFIC_FILE
    : undefined;

const trafficKeyFile = resolve(values['traffic-key-file'] ?? TRAFFIC_KEY_FILE);

/** The key that seals the credentials file, created (0600) when missing (D-140). */
function ensureTrafficKey(file: string): Uint8Array {
  mkdirSync(dirname(file), { recursive: true });
  try {
    writeFileSync(file, newTrafficKey(), { flag: 'wx', mode: 0o600 });
    say(`Created the demo traffic key ${file}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const key = parseTrafficKey(readFileSync(file, 'utf8'));
  if (!key) throw new Error(`${file} is not a demo traffic key (base64 of 32 bytes).`);
  return key;
}

/** What the sealed credentials file holds now, or null (missing, plaintext or another key). */
function currentTraffic(file: string, key: Uint8Array) {
  if (!existsSync(file)) return null;
  return openTrafficCredentials(readFileSync(file, 'utf8'), key);
}

try {
  const password = process.env.SEED_OWNER_PASSWORD?.trim() || undefined;
  if (!password && process.env.NODE_ENV === 'production') {
    throw new Error('Set SEED_OWNER_PASSWORD: there is no default password in production.');
  }
  if (
    trafficFile &&
    process.env.NODE_ENV === 'production' &&
    process.env.WEIR_ALLOW_DEMO_TRAFFIC !== 'true'
  ) {
    throw new Error('--traffic writes API keys to a file: set WEIR_ALLOW_DEMO_TRAFFIC=true.');
  }
  ensureDevKek();
  const trafficKey = trafficFile ? ensureTrafficKey(trafficKeyFile) : undefined;
  const providers = fakeProviders();
  const authSecret = process.env.BETTER_AUTH_SECRET?.trim() || undefined;
  const seeded = await seedReferenceTenant({
    ownerPassword: password ?? DEV_PASSWORD,
    ...(process.env.SEED_OWNER_EMAIL ? { ownerEmail: process.env.SEED_OWNER_EMAIL } : {}),
    hashPassword,
    // Per-organisation data keys (D-116).
    vault: secretsVaultFromEnv(process.env),
    ...(demoStub ? { demo: { baseUrl: demoStub, flows: demoFlows(demoStub) } } : {}),
    // The NQG, Nordly Apartments and NGN documents (T3.6, D-121, D-136); the engine indexes them.
    knowledgeFile: (path) => new Uint8Array(readFileSync(join(KNOWLEDGE_FIXTURES, path))),
    ...(providers ? { providers } : {}),
    // D-200: two sample members get an authenticator app, sealed as Better Auth seals it.
    ...(authSecret
      ? { sealTwoFactor: (plain: string) => symmetricEncrypt({ key: authSecret, data: plain }) }
      : {}),
    // T7.10: the demo PMS MCP connection (infra/demo/phase-7 runs the stub server).
    ...(process.env.WEIR_DEMO_PMS_MCP_URL ? { pmsMcpUrl: process.env.WEIR_DEMO_PMS_MCP_URL } : {}),
    ...(trafficFile && trafficKey
      ? { traffic: { current: currentTraffic(trafficFile, trafficKey) } }
      : {}),
  });
  const flows = Object.values(seeded.flows).flat();
  const web = process.env.BETTER_AUTH_URL ?? 'http://127.0.0.1:3000';
  say(
    seeded.created ? 'Reference tenant created.' : 'Reference tenant already there; gaps filled.',
  );
  say(`  Organisation: Northquay Group (${seeded.slug})`);
  for (const [key, id] of Object.entries(seeded.workspaces)) say(`  Workspace ${key}: ${id}`);
  say(`  Owner: ${seeded.ownerEmail}${password ? '' : ` / ${DEV_PASSWORD}`}`);
  say(
    `  Members: ${seeded.members.map((m) => `${m.key} (${m.role}${m.status === 'invited' ? ', invited' : ''})`).join(', ')}; they sign in with the owner's password`,
  );
  say(
    `  API keys (Arvel, secrets not kept): ${seeded.apiKeys.filter((k) => k.created).length} created, ${seeded.apiKeys.length} in all`,
  );
  const contracts = Object.values(seeded.contracts).flat();
  say(
    `  Contracts: ${contracts.filter((c) => c.created).length} created, ${contracts.length} in all`,
  );
  say(
    `  MCP connection (Arvel, pms.*): ${seeded.mcpConnection.created ? 'created' : 'already there'}`,
  );
  say(
    `  Flows: ${flows.filter((f) => f.created).length} created, ${flows.filter((f) => f.repaired).length} repaired (D-136), ${flows.filter((f) => f.version !== null).length} published now`,
  );
  say(
    `  Agents: ${Object.values(seeded.agents).flat().length}, knowledge sources: ${seeded.knowledge.length}`,
  );
  say(
    seeded.providers.length > 0
      ? `  Model providers (fake, D-126): ${seeded.providers.map((p) => `${p.provider}${p.created ? ' connected' : ' already connected'}`).join(', ')}`
      : '  Model providers: none connected. Connect keys in Settings > Model providers, or seed with WEIR_MODEL_PROVIDERS=fake for offline demos.',
  );
  if (demoStub) {
    say(`  Demo stub connection: ${seeded.connections.demoStub} -> ${demoStub}`);
    for (const flow of seeded.demoFlows) {
      say(`  Demo flow ${flow.flowId}: ${flow.key}${flow.created ? ` (v${flow.version})` : ''}`);
    }
  }
  // Web chat channels (D-124): the signing secret is sealed in the vault and never printed
  // (golden rule 6, D-140). `--traffic` hands it to the generator in its sealed file.
  for (const [key, chat] of Object.entries(seeded.webchats)) {
    const workspaceId = seeded.workspaces[key as keyof typeof seeded.workspaces];
    say(`  Web chat channel (${key}): POST /v1/hooks/${workspaceId}/${chat.slug}`);
  }
  say(
    trafficFile
      ? '  Web chat signing secrets: sealed in the vault, not shown; the traffic generator reads them from its sealed file'
      : '  Web chat signing secrets: sealed in the vault, not shown; seed with --traffic for the traffic generator',
  );
  if (trafficFile && trafficKey && seeded.traffic) {
    mkdirSync(dirname(trafficFile), { recursive: true });
    writeFileSync(trafficFile, sealTrafficCredentials(seeded.traffic.credentials, trafficKey), {
      mode: 0o600,
    });
    chmodSync(trafficFile, 0o600);
    say(
      `  Demo traffic credentials: sealed in ${trafficFile} with the key ${trafficKeyFile} (${seeded.traffic.keysCreated} "Demo traffic" keys created)`,
    );
    say('  Generate traffic: node infra/demo/traffic.mjs --rate 20');
  }
  say(`  Sign in: ${web}/sign-in`);
} catch (error) {
  if (error instanceof ValidationFailed) {
    const issues = error.issues.map((issue) => `  ${issue.path}: ${issue.message}`);
    process.stderr.write([error.detail, ...issues, ''].join('\n'));
  } else if (isWeirError(error) || error instanceof Error) {
    process.stderr.write(`Seeding failed: ${error.message}\n`);
  } else {
    process.stderr.write(`Seeding failed: ${String(error)}\n`);
  }
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
