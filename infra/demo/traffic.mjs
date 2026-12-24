#!/usr/bin/env node
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: standalone demo script, not a Turborepo task
// Demo traffic generator (BUILD_PLAN T4.6, D-136): posts a realistic mix of guest messages and
// events to the reference tenant over the public interfaces only, so a demo shows live activity:
//
//   guest messages  signed web chat deliveries, POST /v1/hooks/{workspace}/website-chat
//                   (Arvel Apartments and Nordly Apartments); the Guest Experience agents answer them
//   bookings        POST /v1/events pms.booking.created with Arvel's "Demo traffic" key, now and
//                   then resent with the same Idempotency-Key to show duplicate handling
//   client briefs   POST /v1/events ngn.client.request.received (Northquay Global Network)
//   quote requests  POST /v1/events ngn.quote.request, a contract call (contracts:call) that
//                   starts "Supplier quote" and its approval
//
// The weights follow the prototype's generator (sim-engine §8.11). Credentials come from
// `pnpm db:seed -- --traffic`: infra/compose/secrets/demo-traffic.json, sealed with AES-256-GCM
// under the key in infra/compose/secrets/demo-traffic.key (D-140); the generator opens it in
// memory only. Guest words, names and secrets are never printed: each line shows the kind, the
// HTTP status and the event ID.
//
// Usage: node infra/demo/traffic.mjs [options]
//   --credentials <file>  sealed credentials file (default infra/compose/secrets/demo-traffic.json)
//   --key-file <file>     key that seals it (default infra/compose/secrets/demo-traffic.key)
//   --api-url <url>       the api (default $WEIR_API_URL or http://127.0.0.1:3001)
//   --rate <n>            deliveries per minute (default 12, at most 600)
//   --duration <seconds>  stop after this long (default: run until Ctrl+C)
//   --count <n>           stop after n deliveries
//   --seed <n>            seed of the random mix, for a repeatable run
//   --dry-run             print what would be sent, send nothing (no credentials needed)
//   --json                one JSON line per delivery instead of text
//
// Node 22 or later, no dependencies. Exits 1 when the api refuses the credentials or a delivery
// fails with a server error, so a smoke run in CI notices.

import { createDecipheriv, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const DEFAULT_CREDENTIALS = join(root, 'infra', 'compose', 'secrets', 'demo-traffic.json');
const DEFAULT_KEY_FILE = join(root, 'infra', 'compose', 'secrets', 'demo-traffic.key');
/** The sealed file's marker and version (packages/core/src/seed/traffic-credentials.ts, D-140). */
const SEALED_KIND = 'weir-demo-traffic';
const SEALED_VERSION = 2;
const MAX_RATE = 600;
const MAX_IN_FLIGHT = 8;
/** Stop after this many refusals in a row that mean the setup is wrong. */
const MAX_SETUP_FAILURES = 3;

// ---------------------------------------------------------------------------------------------
// Fixtures (sim-engine §8.10). Fictional people of the prototype.

const GUESTS = [
  ['Amelia Hart', 'AA-24811', 'Shoreditch 4.12'],
  ['Jonas Weber', 'AA-24830', 'Shoreditch 2.03'],
  ['Sofia Russo', 'AA-24847', 'Old Street 6.01'],
  ['Kwame Mensah', 'AA-24852', 'Old Street 3.07'],
  ['Hannah Cole', 'AA-24866', 'Shoreditch 5.05'],
  ['Diego Alvarez', 'AA-24871', 'Hoxton 1.02'],
  ['Mei Lin', 'AA-24879', 'Hoxton 2.11'],
  ['Oliver Grant', 'AA-24890', 'Old Street 7.04'],
  ['Fatima Noor', 'AA-24902', 'Shoreditch 3.09'],
  ['Lucas Moreau', 'AA-24915', 'Hoxton 4.06'],
];
const DK_GUESTS = [
  ['Freja Nielsen', 'NA-11802', 'Nørrebro 2.4'],
  ['Mads Larsen', 'NA-11815', 'Vesterbro 1.1'],
  ['Ida Hansen', 'NA-11829', 'Østerbro 3.2'],
  ['Elias Berg', 'NA-11840', 'Vesterbro 4.3'],
];
const NGN_BRIEFS = [
  ['CL-2201', 'Amsterdam', 2800, 90],
  ['CL-2207', 'Dublin', 3200, 180],
  ['CL-2213', 'Lisbon', 2100, 60],
  ['CL-2219', 'Berlin', 2500, 120],
  ['CL-2225', 'Copenhagen', 3600, 30],
];
const BOOKING_NAMES = ['Grace Taylor', 'Noah Evans', 'Isla Wright', 'Leo Patel', 'Ava Collins'];
const UNITS = ['Shoreditch 1.04', 'Shoreditch 6.02', 'Old Street 2.10', 'Hoxton 3.03'];

/** Guest messages per intent, worded so the fake guest desk (D-124) reads the same intent. */
const MESSAGES = {
  early: [
    'Hi, could we check in early at {time}? Our flight lands first thing.',
    'Is early check-in at {time} possible tomorrow?',
    'We arrive at {time}, can we check in early?',
  ],
  issue: [
    "The heating isn't working and the flat is freezing.",
    "There's a leak under the kitchen sink.",
    "The wifi doesn't work in the bedroom.",
    'The oven is broken, it will not turn on.',
  ],
  refund: [
    'We had to leave a night early. Could I get a refund of £{amount} for the unused night?',
    'Can I have my money back for the parking we did not use? It was £{amount}.',
  ],
  general: [
    "What's the wifi password?",
    'Where can we park near the building?',
    'What time is check-out?',
    'Are there any good places for breakfast nearby?',
  ],
  amend: ['Can we extend our stay by two nights?', 'Could we add another night to the booking?'],
};
const DK_MESSAGES = {
  issue: [
    'Radiatoren virker ikke i soveværelset.',
    "The heating isn't working (varmen virker ikke).",
  ],
  general: ['Hvornår er udtjekning?', 'What is the wifi network called?'],
};

/** sim-engine §8.11 weights, plus direct quote requests over the API (D-136). */
const KIND_WEIGHTS = [
  ['arvel_message', 50],
  ['booking', 13],
  ['booking_duplicate', 3],
  ['dk_message', 14],
  ['ngn_brief', 7],
  ['ngn_quote', 3],
];
const ARVEL_INTENTS = [
  ['early', 26],
  ['issue', 27],
  ['refund', 9],
  ['general', 31],
  ['amend', 7],
];
const DK_INTENTS = [
  ['issue', 50],
  ['general', 50],
];

// ---------------------------------------------------------------------------------------------
// Randomness: a small seeded generator so a run can be repeated (--seed).

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createPicker(seed) {
  const random = mulberry32(seed);
  const int = (min, max) => min + Math.floor(random() * (max - min + 1));
  const one = (list) => list[Math.floor(random() * list.length)];
  const weighted = (pairs) => {
    const total = pairs.reduce((sum, [, w]) => sum + w, 0);
    let roll = random() * total;
    for (const [value, weight] of pairs) {
      roll -= weight;
      if (roll < 0) return value;
    }
    return pairs[pairs.length - 1][0];
  };
  return { random, int, one, weighted };
}

// ---------------------------------------------------------------------------------------------
// Building deliveries (pure: no network, no clock except `now`).

const pad = (n) => String(n).padStart(2, '0');
const isoDate = (date) => date.toISOString().slice(0, 10);

/** The web chat body of one guest message (D-124 `webchatInboundSchema`). */
function guestMessage(pick, state, workspace, guests, intentWeights, messages) {
  const [name, reservationId, unit] = pick.one(guests);
  const intent = pick.weighted(intentWeights);
  const text = pick
    .one(messages[intent])
    .replaceAll('{time}', `${pad(pick.int(8, 13))}:${pick.one(['00', '15', '30', '45'])}`)
    .replaceAll('{amount}', String(pick.int(4, 30) * 5));
  // One conversation per guest for this run, so follow-ups thread.
  const conversationId = `traffic-${state.runTag}-${reservationId}`;
  state.sequence += 1;
  return {
    kind: workspace === 'arvel' ? 'arvel_message' : 'dk_message',
    detail: intent,
    workspace,
    transport: 'webchat',
    body: {
      messageId: `traffic-${state.runTag}-${state.sequence}`,
      conversationId,
      message: text,
      guest: { name, reservationId, unit },
    },
  };
}

function booking(pick, state, now) {
  const reservationId = `AA-${pick.int(25000, 29999)}`;
  const arrival = new Date(now.getTime() + pick.int(4, 40) * 86_400_000);
  const delivery = {
    kind: 'booking',
    detail: 'pms.booking.created',
    workspace: 'arvel',
    transport: 'events',
    idempotencyKey: `pms:${reservationId}`,
    body: {
      name: 'pms.booking.created',
      data: {
        reservationId,
        guestName: pick.one(BOOKING_NAMES),
        unit: pick.one(UNITS),
        arrival: isoDate(arrival),
        nights: pick.int(2, 14),
        conversationId: `traffic-${state.runTag}-${reservationId}`,
      },
    },
  };
  state.lastBooking = delivery;
  return delivery;
}

function ngnBrief(pick) {
  const [clientId, city, budget, nights] = pick.one(NGN_BRIEFS);
  return {
    kind: 'ngn_brief',
    detail: 'ngn.client.request.received',
    workspace: 'ngn',
    transport: 'events',
    body: { name: 'ngn.client.request.received', data: { clientId, city, budget, nights } },
  };
}

function ngnQuote(pick, state, now) {
  const [clientId, city, budget, nights] = pick.one(NGN_BRIEFS);
  const moveIn = isoDate(new Date(now.getTime() + pick.int(14, 90) * 86_400_000));
  state.sequence += 1;
  return {
    kind: 'ngn_quote',
    detail: 'ngn.quote.request',
    workspace: 'ngn',
    transport: 'events',
    idempotencyKey: `quote:${state.runTag}:${state.sequence}`,
    body: { name: 'ngn.quote.request', data: { clientId, city, budget, moveIn, nights } },
  };
}

/** The next delivery of the mix. */
export function nextDelivery(pick, state, now) {
  const kind = pick.weighted(KIND_WEIGHTS);
  switch (kind) {
    case 'arvel_message':
      return guestMessage(pick, state, 'arvel', GUESTS, ARVEL_INTENTS, MESSAGES);
    case 'dk_message':
      return guestMessage(pick, state, 'ndk', DK_GUESTS, DK_INTENTS, DK_MESSAGES);
    case 'booking_duplicate':
      if (state.lastBooking) {
        return { ...state.lastBooking, kind: 'booking_duplicate', detail: 'resent booking' };
      }
      return booking(pick, state, now);
    case 'booking':
      return booking(pick, state, now);
    case 'ngn_brief':
      return ngnBrief(pick);
    default:
      return ngnQuote(pick, state, now);
  }
}

/** `Weir-Signature: t=<unix>,v1=<hex>` over `{t}.{body}` (FR-113, D-124). */
export function signature(secret, body, now) {
  const t = Math.floor(now.getTime() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.`).update(body).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** The HTTP request for a delivery. */
export function requestFor(delivery, credentials, apiUrl, now) {
  const workspace = credentials.workspaces[delivery.workspace];
  const body = JSON.stringify(delivery.body);
  if (delivery.transport === 'webchat') {
    if (!workspace.webchat) throw new Error(`${delivery.workspace} has no web chat channel`);
    return {
      url: `${apiUrl}/v1/hooks/${workspace.workspaceId}/${workspace.webchat.slug}`,
      headers: {
        'content-type': 'application/json',
        'weir-signature': signature(workspace.webchat.secret, body, now),
      },
      body,
    };
  }
  return {
    url: `${apiUrl}/v1/events`,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${workspace.apiKey}`,
      ...(delivery.idempotencyKey ? { 'idempotency-key': delivery.idempotencyKey } : {}),
    },
    body,
  };
}

// ---------------------------------------------------------------------------------------------
// Running

function options(argv) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: {
      credentials: { type: 'string' },
      'key-file': { type: 'string' },
      'api-url': { type: 'string' },
      rate: { type: 'string' },
      duration: { type: 'string' },
      count: { type: 'string' },
      seed: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  });
  const number = (name, value, fallback, min, max) => {
    if (value === undefined) return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) {
      throw new Error(`--${name} must be a number from ${min} to ${max}`);
    }
    return n;
  };
  return {
    help: values.help,
    credentials: resolve(values.credentials ?? DEFAULT_CREDENTIALS),
    keyFile: resolve(values['key-file'] ?? DEFAULT_KEY_FILE),
    apiUrl: (values['api-url'] ?? process.env.WEIR_API_URL ?? 'http://127.0.0.1:3001').replace(
      /\/$/,
      '',
    ),
    rate: number('rate', values.rate, 12, 0.1, MAX_RATE),
    duration: number('duration', values.duration, 0, 0, 7 * 86_400),
    count: number('count', values.count, 0, 0, 1_000_000),
    seed: number('seed', values.seed, Date.now() % 2_147_483_647, 0, 2 ** 31),
    dryRun: values['dry-run'],
    json: values.json,
  };
}

/** Placeholder credentials for --dry-run: the shape only, nothing that authenticates. */
const DRY_RUN_CREDENTIALS = {
  version: 1,
  orgSlug: 'nqg',
  workspaces: Object.fromEntries(
    ['arvel', 'ndk', 'ngn'].map((key) => [
      key,
      {
        workspaceId: `ws_dry_run_${key}`,
        apiKeyId: 'key_dry_run',
        apiKey: 'cdt_dry_run',
        webchat: key === 'ngn' ? null : { slug: 'website-chat', secret: 'whsec_dry_run' },
      },
    ]),
  ),
};

/** The 32-byte sealing key from the key file (base64), or null. */
function readKey(keyFile) {
  let text;
  try {
    text = readFileSync(keyFile, 'utf8').trim();
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9+/]{43}=$/.test(text)) return null;
  const key = Buffer.from(text, 'base64');
  return key.byteLength === 32 ? key : null;
}

/** Opens the sealed file (AES-256-GCM, D-140); the plaintext stays in memory. */
export function openCredentials(text, key) {
  const sealed = JSON.parse(text);
  if (sealed?.kind !== SEALED_KIND || sealed.version !== SEALED_VERSION) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'), {
    authTagLength: 16,
  });
  decipher.setAAD(Buffer.from(`${SEALED_KIND}:${SEALED_VERSION}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(sealed.data, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString('utf8'));
}

function loadCredentials(file, keyFile) {
  const reseed = 'Run "pnpm db:seed -- --traffic" (or pass --credentials and --key-file).';
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`No credentials at ${file}. ${reseed}`);
  }
  const key = readKey(keyFile);
  if (!key) throw new Error(`No demo traffic key at ${keyFile}. ${reseed}`);
  let parsed;
  try {
    parsed = openCredentials(text, key);
  } catch {
    throw new Error(`${file} does not open with the key ${keyFile}. ${reseed}`);
  }
  if (parsed?.version !== 1 || typeof parsed.workspaces !== 'object') {
    throw new Error(`${file} is not a sealed demo traffic credentials file. ${reseed}`);
  }
  return parsed;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function main(argv) {
  const opts = options(argv);
  if (opts.help) {
    process.stdout.write(
      'Usage: node infra/demo/traffic.mjs [--rate n] [--duration s] [--count n] [--seed n] [--api-url url] [--credentials file] [--key-file file] [--dry-run] [--json]\n',
    );
    return 0;
  }
  const credentials = opts.dryRun
    ? DRY_RUN_CREDENTIALS
    : loadCredentials(opts.credentials, opts.keyFile);
  const pick = createPicker(opts.seed);
  const state = { runTag: randomUUID().slice(0, 8), sequence: 0, lastBooking: null };
  const tally = new Map();
  const say = (line) => process.stdout.write(`${line}\n`);
  let stopping = false;
  let failed = false;
  let setupFailures = 0;
  let pausedUntil = 0;
  const inFlight = new Set();
  const onSignal = () => {
    stopping = true;
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  if (!opts.json) {
    say(
      `Demo traffic: ${opts.rate}/min to ${opts.dryRun ? '(dry run)' : opts.apiUrl}, seed ${opts.seed}${opts.count ? `, ${opts.count} deliveries` : ''}${opts.duration ? `, ${opts.duration} s` : ''}. Ctrl+C stops.`,
    );
  }

  const report = (delivery, status, extra) => {
    const key = `${delivery.kind} ${status}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
    if (opts.json) {
      say(JSON.stringify({ kind: delivery.kind, detail: delivery.detail, status, ...extra }));
    } else {
      const time = new Date().toISOString().slice(11, 19);
      const id = extra.eventId ?? extra.problem ?? '';
      say(
        `${time}  ${delivery.workspace.padEnd(5)}  ${delivery.kind.padEnd(17)}  ${delivery.detail.padEnd(28)}  ${String(status).padEnd(4)}  ${id}`,
      );
    }
  };

  async function send(delivery) {
    const now = new Date();
    if (opts.dryRun) {
      requestFor(delivery, credentials, opts.apiUrl, now);
      report(delivery, 'dry', {});
      return;
    }
    const request = requestFor(delivery, credentials, opts.apiUrl, now);
    let response;
    try {
      response = await fetch(request.url, {
        method: 'POST',
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      report(delivery, 'ERR', { problem: error instanceof Error ? error.name : 'error' });
      failed = true;
      setupFailures += 1;
      return;
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const eventId = payload?.eventId ?? payload?.event?.id ?? undefined;
    const problem = payload?.title ?? undefined;
    report(delivery, response.status, {
      ...(eventId ? { eventId } : {}),
      ...(response.ok ? {} : problem ? { problem } : {}),
    });
    if ([401, 403, 404].includes(response.status)) {
      setupFailures += 1;
      failed = true;
    } else {
      setupFailures = 0;
    }
    if (response.status >= 500) failed = true;
    if (response.status === 429) {
      const wait = Number(response.headers.get('retry-after') ?? '1');
      pausedUntil = Date.now() + (Number.isFinite(wait) ? wait : 1) * 1000;
    }
  }

  const started = Date.now();
  const interval = 60_000 / opts.rate;
  let sent = 0;
  while (!stopping) {
    if (opts.count && sent >= opts.count) break;
    if (opts.duration && Date.now() - started >= opts.duration * 1000) break;
    if (setupFailures >= MAX_SETUP_FAILURES) {
      process.stderr.write(
        'The api refused the credentials or could not be reached several times in a row. Is the stack up, and was the seed run with --traffic against this database?\n',
      );
      break;
    }
    if (Date.now() < pausedUntil) {
      await sleep(Math.min(pausedUntil - Date.now(), 1_000));
      continue;
    }
    while (inFlight.size >= MAX_IN_FLIGHT) await Promise.race(inFlight);
    const delivery = nextDelivery(pick, state, new Date());
    const task = send(delivery).finally(() => inFlight.delete(task));
    inFlight.add(task);
    sent += 1;
    if (opts.count && sent >= opts.count) break;
    // ±30% jitter so the activity looks organic.
    await sleep(interval * (0.7 + pick.random() * 0.6));
  }
  await Promise.all(inFlight);
  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);

  const summary = [...tally.entries()].sort(([a], [b]) => a.localeCompare(b));
  if (opts.json) {
    say(JSON.stringify({ summary: Object.fromEntries(summary), sent, failed }));
  } else {
    say(`Sent ${sent} in ${Math.round((Date.now() - started) / 1000)} s:`);
    for (const [key, n] of summary) say(`  ${key}: ${n}`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
