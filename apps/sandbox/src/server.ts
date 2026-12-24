// The sandbox HTTP server (SPEC §7.5): POST /execute for the engine, GET /health for Docker and the
// deploy script. Each request gets an OTel SERVER span continuing the engine's `traceparent`, which
// is forwarded on capability callbacks (CONVENTIONS §12). In production the sandbox exports no
// telemetry (D-62); the engine's client span carries `durationMs` and the log count instead.
//
// Nothing from the request body (source, input, values, logs) is ever logged or put on spans: it
// may hold personal data (golden rule 8).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  context,
  propagation,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import {
  PROBLEM_CONTENT_TYPE,
  problemType,
  SANDBOX_EXECUTE_PATH,
  SANDBOX_REQUEST_MAX_BYTES,
  type SandboxExecuteRequest,
  type SandboxExecuteResponse,
  sandboxExecuteRequestSchema,
  Unauthorized,
} from '@weir/schemas';
import { getTracer, type Logger } from '@weir/telemetry';
import type { SecretCheck } from './auth';
import { handleHealth, sendJson } from './health-server';
import type { Limiter } from './limiter';

export type SandboxServerOptions = {
  isHealthy: () => boolean;
  checkSecret: SecretCheck;
  limiter: Limiter;
  execute: (
    request: SandboxExecuteRequest,
    callbackHeaders: Record<string, string>,
  ) => Promise<SandboxExecuteResponse>;
  logger?: Pick<Logger, 'info' | 'warn'>;
};

/** Seconds a caller should wait before retrying a `busy` answer. */
const RETRY_AFTER_S = 1;

type Problem = {
  status: number;
  code: string;
  title: string;
  detail: string;
  errors?: { path: string; message: string }[];
};

function sendProblem(res: ServerResponse, problem: Problem, headers: Record<string, string> = {}) {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  const { code, status, title, detail, errors } = problem;
  sendJson(
    res,
    status,
    { type: problemType(code), title, status, detail, code, ...(errors ? { errors } : {}) },
    PROBLEM_CONTENT_TYPE,
  );
  return status;
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
  });
}

/**
 * Reads and drops the rest of a refused body (bounded in time) so the client sees the problem
 * response instead of a connection reset. Only authenticated callers get this far.
 */
function discard(req: IncomingMessage, maxWaitMs = 5_000): Promise<void> {
  if (req.readableEnded) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, maxWaitMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    req.once('end', done);
    req.once('error', done);
    req.resume();
  });
}

const tooLarge: Problem = {
  status: 413,
  code: 'payload_too_large',
  title: 'Payload too large',
  detail: `The request body is larger than ${SANDBOX_REQUEST_MAX_BYTES / 1024 / 1024} MB.`,
};

async function handleExecute(
  req: IncomingMessage,
  res: ServerResponse,
  options: SandboxServerOptions,
  span: Span,
): Promise<number> {
  if (req.method !== 'POST') {
    return sendProblem(
      res,
      {
        status: 405,
        code: 'method_not_allowed',
        title: 'Method not allowed',
        detail: 'Use POST to run code.',
      },
      { allow: 'POST' },
    );
  }
  if (!options.checkSecret(req.headers.authorization)) {
    // Never read the body of an unauthenticated request.
    res.setHeader('connection', 'close');
    const { status, code, title, detail } = new Unauthorized(
      'The sandbox secret is missing or wrong.',
    ).toProblemDetails();
    return sendProblem(res, { status, code, title, detail }, { 'www-authenticate': 'Bearer' });
  }
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > SANDBOX_REQUEST_MAX_BYTES) {
    await discard(req);
    res.setHeader('connection', 'close');
    return sendProblem(res, tooLarge);
  }
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    return sendProblem(res, {
      status: 415,
      code: 'unsupported_media_type',
      title: 'Unsupported media type',
      detail: 'Send the request as application/json.',
    });
  }

  let body: unknown;
  try {
    body = JSON.parse((await readBody(req, SANDBOX_REQUEST_MAX_BYTES)).toString('utf8'));
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      await discard(req);
      res.setHeader('connection', 'close');
      return sendProblem(res, tooLarge);
    }
    return sendProblem(res, {
      status: 400,
      code: 'invalid_request',
      title: 'Invalid request',
      detail: 'The request body is not valid JSON.',
    });
  }
  const parsed = sandboxExecuteRequestSchema.safeParse(body);
  if (!parsed.success) {
    return sendProblem(res, {
      status: 400,
      code: 'invalid_request',
      title: 'Invalid request',
      detail: 'The request does not match the sandbox protocol.',
      errors: parsed.error.issues.slice(0, 20).map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    });
  }

  const release = await options.limiter.acquire();
  if (!release) {
    span.setAttribute('weir.sandbox.busy', true);
    return sendProblem(
      res,
      {
        status: 503,
        code: 'busy',
        title: 'Sandbox busy',
        detail: 'Every execution slot is in use. Retry shortly.',
      },
      { 'retry-after': String(RETRY_AFTER_S) },
    );
  }
  try {
    const callbackHeaders: Record<string, string> = {};
    propagation.inject(context.active(), callbackHeaders);
    // Production runs without the OTel SDK (D-62), so nothing is injected: pass the engine's own
    // trace context through unchanged so the callback still joins the engine's trace.
    if (!callbackHeaders.traceparent) {
      for (const name of ['traceparent', 'tracestate'] as const) {
        const value = req.headers[name];
        if (typeof value === 'string' && value.length <= 512) callbackHeaders[name] = value;
      }
    }
    const result = await options.execute(parsed.data, callbackHeaders);
    span.setAttributes({
      'weir.sandbox.ok': result.ok,
      'weir.sandbox.duration_ms': result.durationMs,
      'weir.sandbox.log_count': result.logs.length,
      ...(result.ok ? {} : { 'weir.sandbox.error_code': result.error.code }),
    });
    options.logger?.info(
      {
        ok: result.ok,
        errorCode: result.ok ? undefined : result.error.code,
        durationMs: result.durationMs,
        logCount: result.logs.length,
      },
      'code step executed',
    );
    sendJson(res, 200, result);
    return 200;
  } finally {
    release();
  }
}

const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** The error's class name and code when they look like identifiers; never its message or stack. */
function safeErrorFields(error: unknown): { errorClass: string; errorCode?: string } {
  if (!(error instanceof Error)) return { errorClass: typeof error };
  const errorClass = IDENTIFIER.test(error.name) ? error.name : 'Error';
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' && IDENTIFIER.test(code)
    ? { errorClass, errorCode: code }
    : { errorClass };
}

/** Creates the sandbox server. Call `listen` from health-server.ts to start it. */
export function createSandboxServer(options: SandboxServerOptions): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const route = path === SANDBOX_EXECUTE_PATH || path === '/health' ? path : 'unmatched';
    const parent = propagation.extract(ROOT_CONTEXT, req.headers);
    const span = getTracer('@weir/app-sandbox').startSpan(
      `${req.method ?? 'GET'} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: { 'http.request.method': req.method ?? 'GET', 'http.route': route },
      },
      parent,
    );
    const finish = (status: number) => {
      span.setAttribute('http.response.status_code', status);
      if (status >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    };
    if (route !== SANDBOX_EXECUTE_PATH) {
      finish(handleHealth(req, res, { service: 'sandbox', isHealthy: options.isHealthy }));
      return;
    }
    context
      .with(trace.setSpan(parent, span), () => handleExecute(req, res, options, span))
      .then(finish, (error: unknown) => {
        // Rule 8: the error may quote user code or input, so log its class and code only.
        options.logger?.warn(safeErrorFields(error), 'execute request failed');
        if (!res.headersSent) {
          finish(
            sendProblem(res, {
              status: 500,
              code: 'internal_error',
              title: 'Internal error',
              detail: 'The sandbox failed to handle the request. Try again.',
            }),
          );
        } else {
          res.destroy();
          finish(500);
        }
      });
  });
  // A request may take the full 10 s execution plus queueing; keep sockets open long enough.
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  return server;
}
