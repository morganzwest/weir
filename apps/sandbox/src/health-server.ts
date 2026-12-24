// Tiny HTTP health endpoint (Docker health check, deploy script). The engine and the sandbox each
// keep a copy: apps may not import each other. The sandbox's main server (server.ts) reuses
// handleHealth for every path other than POST /execute.
// GET /health -> 200 while isHealthy() is true, otherwise 503 (before start, during shutdown).
// Each request gets an OTel SERVER span (CONVENTIONS §12).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { getTracer } from '@weir/telemetry';

export type HealthServerOptions = {
  /** Short service name reported in the body, e.g. `engine`. */
  service: string;
  /** True when the process can do its work. */
  isHealthy: () => boolean;
};

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  contentType = 'application/json',
) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': `${contentType}; charset=utf-8`,
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

/** Answers GET /health, and any other path with a 404 problem. Returns the status sent. */
export function handleHealth(
  req: IncomingMessage,
  res: ServerResponse,
  options: HealthServerOptions,
): number {
  const path = (req.url ?? '/').split('?')[0];
  if (path === '/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    const healthy = options.isHealthy();
    const status = healthy ? 200 : 503;
    sendJson(res, status, { status: healthy ? 'ok' : 'unavailable', service: options.service });
    return status;
  }
  sendJson(
    res,
    404,
    {
      type: 'urn:weir:problem:not_found',
      title: 'Not found',
      status: 404,
      detail: 'There is no endpoint at this address. Check the method and path.',
      code: 'not_found',
    },
    'application/problem+json',
  );
  return 404;
}

export function createHealthServer(options: HealthServerOptions): Server {
  return createServer((req, res) => {
    const parent = propagation.extract(ROOT_CONTEXT, req.headers);
    const route = (req.url ?? '/').split('?')[0] === '/health' ? '/health' : 'unmatched';
    const span = getTracer(`@weir/app-${options.service}`).startSpan(
      `${req.method ?? 'GET'} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': req.method ?? 'GET', 'http.route': route },
      },
      parent,
    );
    try {
      const status = handleHealth(req, res, options);
      span.setAttribute('http.response.status_code', status);
      if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
    } finally {
      span.end();
    }
  });
}

/** Starts listening; resolves once the port is bound. */
export function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** Stops accepting connections and closes idle keep-alive sockets. */
export function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeIdleConnections();
  });
}
