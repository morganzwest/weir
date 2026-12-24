// The engine's capability callback endpoint (SPEC §7.5, SEC-05, D-100, D-108): the only network
// path out of the sandbox. Code calls `weir.fetch(connectionId, req)`; the sandbox posts
// `{ connectionId, request }` here with the step's capability token, and this server
//
//   1. verifies the token (HMAC, expiry) before reading the body,
//   2. checks the connection is one the step was granted (the sandbox checks too; a compromised
//      sandbox must not be able to skip it),
//   3. checks the attempt the token was minted for is still the step's running attempt, so a
//      token outlives neither a cancelled run nor a retried step,
//   4. caps calls per attempt, and
//   5. hands the call to the `ConnectionFetcher` with the idempotency key.
//
// It listens on `sandbox_net` (compose) and continues the trace from the `traceparent` the sandbox
// forwards. Nothing from the request or response (paths, bodies, headers) is logged or put on spans;
// only IDs, the method and status codes.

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
import type { RunId, TenantCtx } from '@weir/db';
import { canonicalize, sha256Hex } from '@weir/ledger';
import {
  PROBLEM_CONTENT_TYPE,
  problemType,
  SANDBOX_FETCH_MAX_CALLS,
  SANDBOX_FETCH_RESPONSE_MAX_BYTES,
  type SandboxCallbackRequest,
  sandboxCallbackRequestSchema,
  sandboxFetchResponseSchema,
  stepIdempotencyKey,
} from '@weir/schemas';
import { getTracer, type Logger } from '@weir/telemetry';
import type { CapabilityClaims, CapabilityKeys } from './capability';
import { ConnectionCallError, type ConnectionFetcher } from './connection-fetcher';
import { findStep, readRun, withRunTenant } from './store';
import type { Clock } from './types';

/** Route the sandbox calls back on (the capability's `callbackUrl` ends with it). */
export const CAPABILITY_CALLBACK_PATH = '/v1/capability/fetch';
/** Largest callback body accepted (a `weir.fetch` request with its body). */
const CAPABILITY_REQUEST_MAX_BYTES = 1024 * 1024;

/** Copy returned to code as problem `detail` (shown in its error; no IDs beyond the connection). */
export const CAPABILITY_COPY = {
  unauthorized: 'The capability token is missing, invalid or expired.',
  notAllowed: (connectionId: string) =>
    `Connection ${connectionId.slice(0, 100)} is not allowed for this step.`,
  attemptEnded: 'This step attempt is no longer running.',
  tooManyCalls: `weir.fetch can be called at most ${SANDBOX_FETCH_MAX_CALLS} times per step.`,
  tooLarge: `The request is larger than ${CAPABILITY_REQUEST_MAX_BYTES / 1024 / 1024} MB.`,
  invalid: 'The request does not match the capability callback protocol.',
  answerTooLarge: `The service's answer is larger than ${SANDBOX_FETCH_RESPONSE_MAX_BYTES / 1024 / 1024} MB.`,
  failed: 'The connection call failed. Try again later.',
  timedOut: 'The connection did not answer in time.',
} as const;

/**
 * Resolves the tenant when the token's attempt is still the step's running attempt of a running
 * run in the token's tenant; null otherwise.
 */
export type AttemptCheck = (claims: CapabilityClaims) => Promise<TenantCtx | null>;

/** Default `AttemptCheck`: reads the run and step under the run's tenant (RLS applies). */
export const liveAttempt: AttemptCheck = async (claims) => {
  const result = await withRunTenant(claims.runId as RunId, async (tx, tenant) => {
    const run = await readRun(tx, claims.runId as RunId);
    if (run?.status !== 'running') return null;
    if (run.orgId !== claims.orgId || run.workspaceId !== claims.workspaceId) return null;
    const step = await findStep(tx, run.id, claims.nodeId);
    if (step?.status !== 'running' || step.attempt !== claims.attempt) return null;
    return tenant;
  });
  return result?.value ?? null;
};

export interface CapabilityServerOptions {
  keys: CapabilityKeys;
  clock: Clock;
  connections: ConnectionFetcher;
  /** Defaults to `liveAttempt` (database). */
  checkAttempt?: AttemptCheck;
  logger?: Pick<Logger, 'info' | 'warn'>;
}

interface Problem {
  status: number;
  code: string;
  title: string;
  detail: string;
}

const PROBLEMS = {
  notFound: { status: 404, code: 'not_found', title: 'Not found' },
  method: { status: 405, code: 'method_not_allowed', title: 'Method not allowed' },
  unauthorized: { status: 401, code: 'unauthorized', title: 'Unauthorized' },
  forbidden: { status: 403, code: 'forbidden', title: 'Forbidden' },
  invalid: { status: 400, code: 'invalid_request', title: 'Invalid request' },
  tooLarge: { status: 413, code: 'payload_too_large', title: 'Payload too large' },
  mediaType: { status: 415, code: 'unsupported_media_type', title: 'Unsupported media type' },
  tooMany: { status: 429, code: 'rate_limited', title: 'Too many requests' },
  badGateway: { status: 502, code: 'connection_failed', title: 'Connection failed' },
  timeout: { status: 504, code: 'connection_timeout', title: 'Connection timed out' },
} as const;

function send(res: ServerResponse, status: number, body: unknown, contentType: string): number {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': `${contentType}; charset=utf-8`,
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
  return status;
}

function sendProblem(
  res: ServerResponse,
  base: Omit<Problem, 'detail'>,
  detail: string,
  headers: Record<string, string> = {},
): number {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  const { status, code, title } = base;
  return send(
    res,
    status,
    { type: problemType(code), title, status, detail, code },
    PROBLEM_CONTENT_TYPE,
  );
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
        req.resume();
        reject(new BodyTooLarge());
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', reject);
  });
}

const BEARER = /^Bearer[ ]+(\S+)[ ]*$/i;

/**
 * Idempotency key of one call: the step key plus a hash of what is sent, so an interrupted attempt
 * that runs again reuses the key, while two different requests in one attempt do not share one.
 */
export function callIdempotencyKey(claims: CapabilityClaims, call: SandboxCallbackRequest): string {
  const { method, path, query, body } = call.request;
  const digest = sha256Hex(
    canonicalize({
      connectionId: call.connectionId,
      method,
      path,
      query: query ?? null,
      body: body === undefined ? null : body,
    }),
  ).slice(0, 16);
  return `${stepIdempotencyKey(claims.runId, claims.nodeId, claims.attempt)}:${digest}`;
}

/** Counts calls per attempt in this process, dropping counters once their token has expired. */
class CallCounter {
  readonly #counts = new Map<string, { count: number; expiresAt: number }>();

  take(claims: CapabilityClaims, nowMs: number): boolean {
    for (const [key, entry] of this.#counts) {
      if (entry.expiresAt <= nowMs) this.#counts.delete(key);
    }
    const key = stepIdempotencyKey(claims.runId, claims.nodeId, claims.attempt);
    const entry = this.#counts.get(key) ?? { count: 0, expiresAt: claims.expiresAt };
    entry.count += 1;
    this.#counts.set(key, entry);
    return entry.count <= SANDBOX_FETCH_MAX_CALLS;
  }
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  options: CapabilityServerOptions,
  counter: CallCounter,
  span: Span,
): Promise<number> {
  if (req.method !== 'POST') {
    return sendProblem(res, PROBLEMS.method, 'Use POST.', { allow: 'POST' });
  }
  const presented = BEARER.exec(req.headers.authorization ?? '')?.[1];
  const checked = presented
    ? options.keys.verify(presented, options.clock.now().getTime())
    : ({ ok: false, reason: 'malformed' } as const);
  if (!checked.ok) {
    // Never read the body of an unauthenticated request; one answer for every reason.
    span.setAttribute('weir.capability.refused', checked.reason);
    res.setHeader('connection', 'close');
    return sendProblem(res, PROBLEMS.unauthorized, CAPABILITY_COPY.unauthorized, {
      'www-authenticate': 'Bearer',
    });
  }
  const { claims } = checked;
  span.setAttributes({
    'weir.run_id': claims.runId,
    'weir.node_id': claims.nodeId,
    'weir.attempt': claims.attempt,
  });

  if (Number(req.headers['content-length'] ?? 0) > CAPABILITY_REQUEST_MAX_BYTES) {
    res.setHeader('connection', 'close');
    return sendProblem(res, PROBLEMS.tooLarge, CAPABILITY_COPY.tooLarge);
  }
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    return sendProblem(res, PROBLEMS.mediaType, 'Send the request as application/json.');
  }
  let raw: unknown;
  try {
    raw = JSON.parse((await readBody(req, CAPABILITY_REQUEST_MAX_BYTES)).toString('utf8'));
  } catch (error) {
    if (error instanceof BodyTooLarge) {
      res.setHeader('connection', 'close');
      return sendProblem(res, PROBLEMS.tooLarge, CAPABILITY_COPY.tooLarge);
    }
    return sendProblem(res, PROBLEMS.invalid, CAPABILITY_COPY.invalid);
  }
  const parsed = sandboxCallbackRequestSchema.safeParse(raw);
  if (!parsed.success) return sendProblem(res, PROBLEMS.invalid, CAPABILITY_COPY.invalid);
  const call = parsed.data;
  span.setAttributes({
    'weir.connection_id': call.connectionId,
    'http.request.method_original': call.request.method,
  });

  if (!claims.connectionIds.includes(call.connectionId)) {
    return sendProblem(res, PROBLEMS.forbidden, CAPABILITY_COPY.notAllowed(call.connectionId));
  }
  const tenant = await (options.checkAttempt ?? liveAttempt)(claims);
  if (!tenant) return sendProblem(res, PROBLEMS.forbidden, CAPABILITY_COPY.attemptEnded);
  if (!counter.take(claims, options.clock.now().getTime())) {
    return sendProblem(res, PROBLEMS.tooMany, CAPABILITY_COPY.tooManyCalls);
  }

  // The call may take until the token expires (the end of the step's time limit), no longer, and
  // stops when the sandbox hangs up (the step ended).
  const controller = new AbortController();
  const remaining = Math.max(0, claims.expiresAt - options.clock.now().getTime());
  const timer = setTimeout(() => controller.abort(), remaining);
  timer.unref?.();
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', onClose);
  try {
    const answer = await options.connections.fetch({
      tenant,
      runId: claims.runId,
      nodeId: claims.nodeId,
      attempt: claims.attempt,
      connectionId: call.connectionId,
      request: call.request,
      idempotencyKey: callIdempotencyKey(claims, call),
      signal: controller.signal,
    });
    const valid = sandboxFetchResponseSchema.safeParse(answer);
    if (!valid.success) {
      options.logger?.warn(
        { runId: claims.runId },
        'connection fetcher returned an invalid answer',
      );
      return sendProblem(res, PROBLEMS.badGateway, CAPABILITY_COPY.failed);
    }
    const payload = JSON.stringify(valid.data);
    if (Buffer.byteLength(payload) > SANDBOX_FETCH_RESPONSE_MAX_BYTES) {
      return sendProblem(res, PROBLEMS.badGateway, CAPABILITY_COPY.answerTooLarge);
    }
    span.setAttribute('weir.connection.status', valid.data.status);
    return send(res, 200, valid.data, 'application/json');
  } catch (error) {
    if (error instanceof ConnectionCallError) {
      const base =
        error.failure === 'not_found'
          ? PROBLEMS.notFound
          : error.failure === 'refused'
            ? PROBLEMS.forbidden
            : PROBLEMS.badGateway;
      return sendProblem(res, base, error.message.slice(0, 500));
    }
    if (controller.signal.aborted) {
      return sendProblem(res, PROBLEMS.timeout, CAPABILITY_COPY.timedOut);
    }
    // The error may carry URLs or service details: log its class only.
    options.logger?.warn(
      { runId: claims.runId, errorName: error instanceof Error ? error.name : typeof error },
      'connection call failed',
    );
    return sendProblem(res, PROBLEMS.badGateway, CAPABILITY_COPY.failed);
  } finally {
    clearTimeout(timer);
    res.off('close', onClose);
  }
}

/** Creates the callback server; listen on the address the sandbox can reach (`sandbox_net`). */
export function createCapabilityServer(options: CapabilityServerOptions): Server {
  const counter = new CallCounter();
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const route = path === CAPABILITY_CALLBACK_PATH ? path : 'unmatched';
    const parent = propagation.extract(ROOT_CONTEXT, req.headers);
    const span = getTracer('@weir/engine').startSpan(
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
    if (route !== CAPABILITY_CALLBACK_PATH) {
      finish(sendProblem(res, PROBLEMS.notFound, 'There is no endpoint at this address.'));
      return;
    }
    context
      .with(trace.setSpan(parent, span), () => handle(req, res, options, counter, span))
      .then(finish, (error: unknown) => {
        options.logger?.warn(
          { errorName: error instanceof Error ? error.name : typeof error },
          'capability callback failed',
        );
        if (!res.headersSent) {
          finish(sendProblem(res, PROBLEMS.badGateway, CAPABILITY_COPY.failed));
        } else {
          res.destroy();
          finish(500);
        }
      });
  });
  server.requestTimeout = 60_000;
  server.headersTimeout = 10_000;
  return server;
}
