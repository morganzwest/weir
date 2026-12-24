// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: runs in its own container, not a Turborepo task
// HTTPS stub for the Phase 2 demo (infra/demo/phase-2/README.md). Plays an external channel
// manager that honours Idempotency-Key the way payment and booking APIs do: the first request for a
// key performs the effect and stores the answer; any later request with the same key gets the
// stored answer back (header Idempotent-Replayed: true) and performs nothing. Every request is
// logged, so the demo can show which keys arrived and how many effects happened.
//
//   POST /v1/bookings?fail=N&delayMs=M  creates a booking. The first N requests of one run step
//                                       (same key without its :attempt suffix) answer 503. M delays
//                                       the answer after the effect is stored (crash window).
//   GET  /v1/rates?unit=U               nightly rate for a unit (for weir.fetch from code)
//   GET  /admin/requests | /admin/effects, POST /admin/reset, GET /health
//
// No dependencies; state is in memory. Certificates from STUB_CERT_DIR (server.crt, server.key).

import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';

const certDir = process.env.STUB_CERT_DIR ?? '/certs';
const port = Number(process.env.STUB_PORT ?? 8443);

let requests = [];
let effects = new Map();
let failures = new Map();
let bookings = 0;

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rateFor(unit) {
  let hash = 0;
  for (const char of String(unit)) hash = (hash * 31 + char.charCodeAt(0)) % 997;
  return 120 + (hash % 80);
}

async function handle(req, res, body) {
  const url = new URL(req.url ?? '/', 'https://stub.weir.test');
  const key = req.headers['idempotency-key'];
  const entry = {
    at: new Date().toISOString(),
    method: req.method,
    path: url.pathname,
    idempotencyKey: typeof key === 'string' ? key : null,
    status: 0,
    replayed: false,
  };
  if (!url.pathname.startsWith('/admin') && url.pathname !== '/health') requests.push(entry);
  const answer = (status, payload, headers) => {
    entry.status = status;
    json(res, status, payload, headers);
  };

  if (req.method === 'GET' && url.pathname === '/health') return answer(200, { ok: true });
  if (req.method === 'GET' && url.pathname === '/admin/requests') return answer(200, requests);
  if (req.method === 'GET' && url.pathname === '/admin/effects') {
    return answer(
      200,
      [...effects.entries()].map(([k, v]) => ({ idempotencyKey: k, ...v.body })),
    );
  }
  if (req.method === 'POST' && url.pathname === '/admin/reset') {
    requests = [];
    effects = new Map();
    failures = new Map();
    return answer(200, { reset: true });
  }

  if (req.method === 'GET' && url.pathname === '/v1/rates') {
    const unit = url.searchParams.get('unit') ?? '';
    return answer(200, { unit, nightlyRate: rateFor(unit), currency: 'GBP' });
  }

  if (req.method === 'POST' && url.pathname === '/v1/bookings') {
    if (typeof key !== 'string' || key === '') {
      return answer(400, { error: 'Idempotency-Key is required' });
    }
    const stored = effects.get(key);
    if (stored) {
      entry.replayed = true;
      return answer(stored.status, stored.body, { 'idempotent-replayed': 'true' });
    }
    const series = key.replace(/:\d+$/, '');
    const failFirst = Number(url.searchParams.get('fail') || 0);
    const served = failures.get(series) ?? 0;
    if (served < failFirst) {
      failures.set(series, served + 1);
      return answer(503, { error: 'Channel manager is busy', failure: served + 1, of: failFirst });
    }
    let parsed = {};
    try {
      parsed = JSON.parse(body || '{}');
    } catch {
      return answer(400, { error: 'Body is not JSON' });
    }
    bookings += 1;
    const created = {
      status: 201,
      body: {
        bookingRef: `CM-${String(bookings).padStart(5, '0')}`,
        reservationId: parsed.reservationId ?? null,
        total: parsed.total ?? null,
      },
    };
    // The effect happens before the answer, as with a real provider: a caller that dies while
    // waiting must retry with the same key to get this answer instead of a second booking.
    effects.set(key, created);
    const delayMs = Math.min(Number(url.searchParams.get('delayMs') || 0), 60_000);
    if (delayMs > 0) await sleep(delayMs);
    return answer(created.status, created.body);
  }

  return answer(404, { error: 'Not found' });
}

const server = createServer(
  {
    cert: readFileSync(join(certDir, 'server.crt')),
    key: readFileSync(join(certDir, 'server.key')),
  },
  (req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      handle(req, res, body).catch((error) => {
        process.stderr.write(`stub error: ${error?.message ?? error}\n`);
        if (!res.headersSent) json(res, 500, { error: 'Stub failed' });
      });
    });
  },
);

server.listen(port, '0.0.0.0', () => process.stdout.write(`stub listening on ${port}\n`));
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => server.close(() => process.exit(0)));
