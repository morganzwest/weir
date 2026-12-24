// One OTel SERVER span per inbound request (CONVENTIONS §12), continuing the caller's W3C
// `traceparent` when present, plus one access log line per request.
//
// Hand-rolled with Fastify hooks rather than auto-instrumentation: the bundled ESM build loads
// node:http before telemetry starts, so monkey-patching instrumentations would miss it.
// Attributes carry the route pattern, never the raw URL or query (they may hold personal data).

import {
  context,
  propagation,
  ROOT_CONTEXT,
  type Span,
  SpanKind,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { getTracer } from '@weir/telemetry';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const TRACER_NAME = '@weir/app-api';
/** Health probes run every few seconds; keep them out of the info-level access log. */
const QUIET_ROUTES = new Set(['/health']);

const requestSpans = new WeakMap<FastifyRequest, Span>();

/** The SERVER span of a request, if it is still open. */
export const getRequestSpan = (request: FastifyRequest): Span | undefined =>
  requestSpans.get(request);

const routeOf = (request: FastifyRequest): string => request.routeOptions.url ?? 'unmatched';

export function registerRequestTracing(app: FastifyInstance): void {
  const tracer = getTracer(TRACER_NAME);

  app.addHook('onRequest', (request, _reply, done) => {
    const parent = propagation.extract(ROOT_CONTEXT, request.headers);
    const route = routeOf(request);
    const span = tracer.startSpan(
      `${request.method} ${route}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          'http.request.method': request.method,
          'http.route': route,
          'url.scheme': request.protocol,
        },
      },
      parent,
    );
    requestSpans.set(request, span);
    // Run the rest of the lifecycle (hooks, handler) with this span active.
    context.with(trace.setSpan(parent, span), done);
  });

  app.addHook('onError', (request, _reply, error, done) => {
    const span = requestSpans.get(request);
    span?.recordException(error);
    done();
  });

  app.addHook('onResponse', (request, reply, done) => {
    const span = requestSpans.get(request);
    const statusCode = reply.statusCode;
    if (span) {
      span.setAttribute('http.response.status_code', statusCode);
      if (statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      requestSpans.delete(request);
    }
    const line = {
      method: request.method,
      route: routeOf(request),
      statusCode,
      durationMs: Math.round(reply.elapsedTime),
    };
    if (QUIET_ROUTES.has(line.route)) request.log.debug(line, 'request completed');
    else request.log.info(line, 'request completed');
    done();
  });

  app.addHook('onRequestAbort', (request, done) => {
    const span = requestSpans.get(request);
    if (span) {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'client aborted the request' });
      span.end();
      requestSpans.delete(request);
    }
    done();
  });
}
