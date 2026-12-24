// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: runs in its own container, not a Turborepo task
// HTTPS stand-in for the reference tenant's two external partners (infra/demo/phase-4/README.md,
// D-138): the "SMS gateway" (api.sms-gateway.example) and "Payments" (api.payments.example)
// connections the seed creates (D-111). On the gate's compose network both names resolve here, so
// the seeded "Contractor dispatch" and "Refund request" HTTP steps complete without the internet.
// Honours Idempotency-Key like the real APIs: a repeat gets the stored answer back
// (Idempotent-Replayed: true) and performs nothing.
//
//   POST /v1/messages   (api.sms-gateway.example)  202 { id: "sms_…", status: "queued" }
//   POST /v1/refunds    (api.payments.example)     201 { id: "re_…", status: "succeeded" }
//   GET  /admin/requests                            the request log (host, path, key; no bodies)
//   GET  /health
//
// No dependencies; state is in memory. Certificates from STUB_CERT_DIR (server.crt, server.key).

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';

const certDir = process.env.STUB_CERT_DIR ?? '/certs';
const port = Number(process.env.STUB_PORT ?? 8443);

const requests = [];
const answers = new Map();

const json = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
};

const ROUTES = {
  'api.sms-gateway.example POST /v1/messages': () => [
    202,
    { id: `sms_${randomBytes(8).toString('hex')}`, status: 'queued' },
  ],
  'api.payments.example POST /v1/refunds': () => [
    201,
    { id: `re_${randomBytes(8).toString('hex')}`, status: 'succeeded' },
  ],
};

function handle(req, res) {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '');
  const url = new URL(req.url ?? '/', 'https://partners.invalid');
  if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true });
  if (req.method === 'GET' && url.pathname === '/admin/requests') {
    return json(res, 200, requests);
  }
  const key =
    typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'] : null;
  const entry = {
    at: new Date().toISOString(),
    host,
    method: req.method,
    path: url.pathname,
    idempotencyKey: key,
    status: 0,
    replayed: false,
  };
  requests.push(entry);
  const route = ROUTES[`${host} ${req.method} ${url.pathname}`];
  if (!route) {
    entry.status = 404;
    return json(res, 404, { error: 'not_found' });
  }
  const stored = key ? answers.get(`${host}|${key}`) : undefined;
  if (stored) {
    entry.status = stored[0];
    entry.replayed = true;
    return json(res, stored[0], stored[1], { 'idempotent-replayed': 'true' });
  }
  const answer = route();
  if (key) answers.set(`${host}|${key}`, answer);
  entry.status = answer[0];
  return json(res, answer[0], answer[1]);
}

const server = createServer(
  {
    cert: readFileSync(join(certDir, 'server.crt')),
    key: readFileSync(join(certDir, 'server.key')),
  },
  (req, res) => {
    // Drain the body (never stored: it may carry personal data).
    req.on('data', () => {});
    req.on('end', () => handle(req, res));
  },
);

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`partners stub listening on ${port}\n`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
