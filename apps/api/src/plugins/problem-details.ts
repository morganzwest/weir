// The api's single error handler (CONVENTIONS §5): every error becomes an RFC 9457 problem details
// response `{ type, title, status, detail, code, checks?, errors?, traceId? }` (SPEC §8).
//
// - WeirError subclasses map to their own status, code and extensions.
// - Request validation failures (zod type provider) map to 400 `invalid_request` with `errors`.
// - Fastify's own 4xx errors (code `FST_*`: bad JSON, unsupported media type, body too large,
//   ...) keep their status with a generic detail, because their messages can quote the request.
// - 4xx http-errors (@fastify/sensible `reply.notFound()` and friends) that are marked
//   `expose: true` keep their status and message: the code that threw them wrote that message
//   for the client.
// - Anything else is a 500 `internal_error` with a generic detail; the error is logged, not
//   sent (D-73).
//   That includes errors from libraries that merely carry a `statusCode` or `status` (an HTTP
//   client's upstream 404, a driver error): their status and message describe someone else's
//   request, not this one.
// - A `RateLimited` error (429, D-131) also gets the `Retry-After` header, in whole seconds.

import { STATUS_CODES } from 'node:http';
import { isSpanContextValid } from '@opentelemetry/api';
import {
  type FieldIssue,
  isWeirError,
  PROBLEM_CONTENT_TYPE,
  type ProblemDetails,
  problemType,
  RateLimited,
} from '@weir/schemas';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { getRequestSpan } from './request-tracing';

const INTERNAL_DETAIL =
  'Something went wrong on our side. Try again in a moment. If it keeps happening, contact support and quote the trace ID.';

/** `Bad Request` -> `bad_request`. */
const codeForStatus = (status: number): string =>
  (STATUS_CODES[status] ?? 'error')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');

/** Sentence case per CONVENTIONS §10.3: `Bad Request` -> `Bad request`. */
const titleForStatus = (status: number): string => {
  const phrase = STATUS_CODES[status] ?? 'Error';
  return phrase.charAt(0) + phrase.slice(1).toLowerCase();
};

const genericProblem = (status: number, detail: string, code = codeForStatus(status)) => ({
  type: problemType(code),
  title: titleForStatus(status),
  status,
  detail,
  code,
});

/** JSON pointer `/guest/room` -> `guest.room`, prefixed with the request part (`body.guest.room`). */
function toFieldPath(part: string | undefined, instancePath: string): string {
  const segments = instancePath
    .split('/')
    .filter(Boolean)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  return [part, ...segments].filter(Boolean).join('.');
}

type HttpLikeError = { statusCode?: unknown; status?: unknown; expose?: unknown; code?: unknown };

function clientErrorStatus(error: HttpLikeError): number | undefined {
  const status = typeof error.statusCode === 'number' ? error.statusCode : error.status;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : undefined;
}

/** Fastify's own errors (`@fastify/error`), e.g. `FST_ERR_CTP_INVALID_MEDIA_TYPE`. */
const isFastifyError = (error: HttpLikeError): boolean =>
  typeof error.code === 'string' && error.code.startsWith('FST_');

/** An http-errors error (what @fastify/sensible throws) whose message is meant for the client. */
const isExposedHttpError = (error: HttpLikeError): boolean => error.expose === true;

/** Client-facing detail for Fastify's own errors, by status (their messages can quote input). */
const FASTIFY_DETAILS: Readonly<Record<number, string>> = {
  400: 'The request is not valid. Check the body and headers and try again.',
  413: 'The request body is too large.',
  415: 'This endpoint does not accept that content type. Send application/json.',
};

/** Maps any thrown value to problem details. */
function toProblemDetails(error: unknown): ProblemDetails {
  if (isWeirError(error)) return error.toProblemDetails();

  if (hasZodFastifySchemaValidationErrors(error)) {
    const errors: FieldIssue[] = error.validation.map((issue) => ({
      path: toFieldPath(error.validationContext, issue.instancePath),
      message: issue.message ?? 'Invalid value',
    }));
    return {
      ...genericProblem(
        400,
        'The request is not valid. Fix the fields listed in errors and try again.',
        'invalid_request',
      ),
      title: 'Invalid request',
      errors,
    };
  }

  if (typeof error === 'object' && error !== null) {
    const candidate = error as HttpLikeError & { message?: unknown };
    const status = clientErrorStatus(candidate);
    if (status !== undefined && isFastifyError(candidate)) {
      // JSON.parse messages quote the request body, so never echo them.
      if (candidate.code === 'FST_ERR_CTP_INVALID_JSON_BODY') {
        return genericProblem(400, 'The request body is not valid JSON.', 'invalid_json');
      }
      return genericProblem(status, FASTIFY_DETAILS[status] ?? `${titleForStatus(status)}.`);
    }
    if (status !== undefined && isExposedHttpError(candidate)) {
      const message = typeof candidate.message === 'string' ? candidate.message : '';
      return genericProblem(status, message.length > 0 ? message : `${titleForStatus(status)}.`);
    }
  }

  return {
    ...genericProblem(500, INTERNAL_DETAIL, 'internal_error'),
    title: 'Internal server error',
  };
}

function send(request: FastifyRequest, reply: FastifyReply, problem: ProblemDetails) {
  const spanContext = getRequestSpan(request)?.spanContext();
  const body: ProblemDetails =
    spanContext && isSpanContextValid(spanContext)
      ? { ...problem, traceId: spanContext.traceId }
      : problem;
  return reply.status(body.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(body));
}

export function registerProblemDetails(app: FastifyInstance): void {
  app.setErrorHandler((error: FastifyError | Error, request, reply) => {
    const problem = toProblemDetails(error);
    if (error instanceof RateLimited) reply.header('retry-after', String(error.retryAfter));
    if (problem.status >= 500) {
      request.log.error({ err: error, code: problem.code }, 'request failed');
    } else {
      // Messages of client errors can quote input; log the code only.
      request.log.info({ code: problem.code, statusCode: problem.status }, 'request rejected');
    }
    return send(request, reply, problem);
  });

  app.setNotFoundHandler((request, reply) =>
    send(
      request,
      reply,
      genericProblem(
        404,
        'There is no endpoint at this address. Check the method and path.',
        'not_found',
      ),
    ),
  );
}
