// HTTP step (SPEC §6.3 http, §7.3, FR-64 "http uses https", D-97, D-98, D-106): calls an https
// endpoint, optionally through a stored connection whose credentials are added as headers. The
// side-effect key goes out as `Idempotency-Key`, the same for every automatic retry, so a service
// that honours it applies the step once, and may answer 409 to a retry while it still works on an
// earlier attempt (ADR 0007). Never logs header values or bodies.
//
// In a test run that simulates changes (ADR 0009) a request that is not GET is checked and recorded
// but not sent: the output has `dryRun: true` and the step's sample response as its body.

import {
  hasEncodedPathSeparator,
  isUrlInsideBase,
  methodChangesData,
  renderTemplateText,
  reservedHeaderProblem,
  STEP_CONFLICT_COPY,
  simulatesChanges,
  TemplateValueError,
  type TemplateWarning,
} from '@weir/schemas';
import {
  ConnectionError,
  type ConnectionResolver,
  type ResolvedConnection,
} from '../connection-store';
import { type HttpResponse, type HttpTransport, HttpTransportError } from '../http/transport';
import type { StepHandlerEntry, StepLogInput, StepOutcome } from '../types';

/** Above the transport's 30 s request limit, so its clearer timeout message wins. */
const HTTP_STEP_TIMEOUT_MS = 35_000;

/** Response headers kept in the step output; the rest (cookies, internals) are dropped. */
const KEPT_RESPONSE_HEADERS = [
  'content-type',
  'etag',
  'location',
  'request-id',
  'x-request-id',
  'retry-after',
] as const;

/** Statuses worth trying again: the service may answer differently later. */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

/** Answers after which the service may still do, or have done, the work. */
const maybeAppliedStatus = (status: number): boolean => status >= 500 || status === 408;

/** Step copy (British English; names hosts, statuses and header names, never values). */
export const HTTP_COPY = {
  badUrl: "This step's URL is not a valid https URL after filling in the values.",
  noConnection: 'The connection used by this step no longer exists.',
  outsideConnection: (name: string) => `This step's URL is outside the ${name} connection.`,
  dotSegment: (path: string) =>
    `The value of ${path} is a dot segment in this step's URL, which would change its path.`,
  encodedSeparator: (name: string) =>
    `This step's URL has an encoded slash or backslash in its path, which the ${name} connection does not allow.`,
  headerLineBreak: (name: string) =>
    `The ${name} header has a line break after filling in the values.`,
  badJson: 'The body is not valid JSON after filling in the values.',
  redirect: (status: number) =>
    `The service answered with a redirect (${status}), which steps do not follow.`,
  serverError: (status: number) => `The service answered ${status}.`,
  refused: (status: number) => `The service refused the request (${status}).`,
  dryRun: (method: string, host: string) => `Test run: ${method} ${host} was not sent (dry run)`,
  getBody: 'GET requests are sent without a body.',
  answered: (method: string, host: string, status: number, ms: number) =>
    `${method} ${host} answered ${status} in ${ms} ms`,
} as const;

const warningLogs = (warnings: readonly TemplateWarning[]): StepLogInput[] =>
  warnings.map((w) => ({ level: 'warn', msg: w.message }));

const findHeader = (headers: Readonly<Record<string, string>>, name: string) =>
  Object.keys(headers).find((key) => key.toLowerCase() === name);

/** A JSON body when the step says so, or when it says nothing and the body looks like JSON. */
function isJsonBody(headers: Readonly<Record<string, string>>, body: string): boolean {
  const contentType = findHeader(headers, 'content-type');
  if (contentType !== undefined) return /json/i.test(headers[contentType] ?? '');
  return /^\s*[[{]/.test(body);
}

function parseBody(response: HttpResponse): unknown {
  if (/json/i.test(response.headers['content-type'] ?? '') && response.body.trim() !== '') {
    try {
      return JSON.parse(response.body) as unknown;
    } catch {
      return response.body;
    }
  }
  return response.body;
}

/** ADR 0009: JSON when the sample is JSON, otherwise its text; null when the step has none. */
function sampleBody(sample: string | undefined): unknown {
  if (sample === undefined || sample.trim() === '') return null;
  try {
    return JSON.parse(sample) as unknown;
  } catch {
    return sample;
  }
}

function keptHeaders(response: HttpResponse): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of KEPT_RESPONSE_HEADERS) {
    const value = response.headers[name];
    if (value !== undefined) kept[name] = value;
  }
  return kept;
}

export interface HttpHandlerDeps {
  connections: ConnectionResolver;
  transport: HttpTransport;
}

/** The http step handler (CONVENTIONS §7: no database writes). */
export function createHttpHandler(deps: HttpHandlerDeps): StepHandlerEntry<'http'> {
  return {
    timeoutMs: () => HTTP_STEP_TIMEOUT_MS,
    async run(node, context, stepDeps): Promise<StepOutcome> {
      const { cfg } = node;
      const warnings: TemplateWarning[] = [];
      const render = (template: string, encoding: 'text' | 'json' | 'url') => {
        const rendered = renderTemplateText(template, context.template, { encoding });
        warnings.push(...rendered.warnings);
        return rendered.value;
      };

      // A value of `.` or `..` would be resolved as a dot segment (D-113): the attempt fails below.
      let urlText = cfg.url;
      let dotSegmentPath: string | null = null;
      try {
        urlText = render(cfg.url, 'url');
      } catch (error) {
        if (!(error instanceof TemplateValueError)) throw error;
        dotSegmentPath = error.path;
      }
      const headers: Record<string, string> = {};
      for (const [name, template] of Object.entries(cfg.headers ?? {})) {
        headers[name] = render(template, 'text');
      }
      const json = cfg.body !== undefined && isJsonBody(headers, cfg.body);
      let body = cfg.body === undefined ? undefined : render(cfg.body, json ? 'json' : 'text');
      let connection: ResolvedConnection | null = null;

      const input = () => ({
        method: cfg.method,
        url: urlText,
        connection: connection?.name ?? null,
        headers: Object.keys(headers),
        ...(body === undefined ? {} : { body }),
      });
      const logs = (): StepLogInput[] => {
        // One warning per missing path across URL, headers and body (D-97).
        const byPath = new Map(warnings.map((w) => [w.path, w]));
        return warningLogs([...byPath.values()]);
      };
      const fail = (
        error: string,
        retryable: boolean,
        extra: StepLogInput[] = [],
        maybeApplied = false,
      ): StepOutcome => ({
        kind: 'failed',
        error,
        retryable,
        maybeApplied,
        input: input(),
        logs: [...logs(), ...extra],
      });

      if (dotSegmentPath !== null) return fail(HTTP_COPY.dotSegment(dotSegmentPath), false);
      let url: URL;
      try {
        url = new URL(urlText);
      } catch {
        return fail(HTTP_COPY.badUrl, false);
      }
      if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
        return fail(HTTP_COPY.badUrl, false);
      }
      for (const [name, value] of Object.entries(headers)) {
        if (/[\r\n\0]/.test(value)) return fail(HTTP_COPY.headerLineBreak(name), false);
        const reserved = reservedHeaderProblem(name);
        if (reserved) return fail(reserved, false);
      }

      const extraLogs: StepLogInput[] = [];
      if (body !== undefined && cfg.method === 'GET') {
        body = undefined;
        extraLogs.push({ level: 'warn', msg: HTTP_COPY.getBody });
      }
      if (body !== undefined) {
        if (json) {
          try {
            JSON.parse(body);
          } catch {
            return fail(HTTP_COPY.badJson, false);
          }
        }
        if (findHeader(headers, 'content-type') === undefined) {
          headers['Content-Type'] = json ? 'application/json' : 'text/plain; charset=utf-8';
        }
      }

      if (cfg.connectionId !== undefined) {
        try {
          connection = await deps.connections.resolve(
            { orgId: context.run.orgId, workspaceId: context.run.workspaceId },
            cfg.connectionId,
          );
        } catch (error) {
          if (error instanceof ConnectionError) return fail(error.message, error.retryable);
          throw error;
        }
        if (!connection) return fail(HTTP_COPY.noConnection, false);
        if (!isUrlInsideBase(url, connection.baseUrl)) {
          return fail(HTTP_COPY.outsideConnection(connection.name), false);
        }
        // Parsing resolves `..` but keeps %2F and %5C, which many services decode (D-113).
        if (hasEncodedPathSeparator(url, connection.baseUrl)) {
          return fail(HTTP_COPY.encodedSeparator(connection.name), false);
        }
      }

      if (simulatesChanges(context.run, context.event) && methodChangesData(cfg.method)) {
        return {
          kind: 'completed',
          output: {
            dryRun: true,
            status: 200,
            headers: {},
            body: sampleBody(cfg.sampleResponse),
            latencyMs: 0,
          },
          input: input(),
          logs: [
            ...logs(),
            ...extraLogs,
            { level: 'info', msg: HTTP_COPY.dryRun(cfg.method, url.host) },
          ],
        };
      }

      // Connection credentials win over step headers of the same name; Weir's own come last.
      const merged = new Map<string, [string, string]>();
      const put = (name: string, value: string) => merged.set(name.toLowerCase(), [name, value]);
      for (const [name, value] of Object.entries(headers)) put(name, value);
      for (const [name, value] of Object.entries(connection?.headers ?? {})) put(name, value);
      if (!merged.has('user-agent')) put('User-Agent', 'Weir');
      put('Idempotency-Key', stepDeps.idempotencyKey);
      const outgoing = Object.fromEntries(merged.values());

      const started = performance.now();
      let response: HttpResponse;
      try {
        response = await deps.transport.send({
          method: cfg.method,
          url,
          headers: outgoing,
          ...(body === undefined ? {} : { body }),
          signal: stepDeps.signal,
        });
      } catch (error) {
        if (error instanceof HttpTransportError) {
          const retryable = !['blocked_address', 'too_large', 'unsupported_scheme'].includes(
            error.code,
          );
          return fail(error.message, retryable, extraLogs, error.maybeApplied);
        }
        throw error;
      }
      const latencyMs = Math.round(performance.now() - started);
      const { status } = response;
      const answered: StepLogInput = {
        level: status >= 200 && status < 300 ? 'info' : 'warn',
        msg: HTTP_COPY.answered(cfg.method, url.host, status, latencyMs),
      };
      if (status >= 200 && status < 300) {
        return {
          kind: 'completed',
          output: { status, headers: keptHeaders(response), body: parseBody(response), latencyMs },
          input: input(),
          logs: [...logs(), ...extraLogs, answered],
        };
      }
      if (status >= 300 && status < 400) {
        return fail(HTTP_COPY.redirect(status), false, [...extraLogs, answered]);
      }
      if (status >= 500 || RETRYABLE_STATUSES.has(status)) {
        return fail(
          HTTP_COPY.serverError(status),
          true,
          [...extraLogs, answered],
          maybeAppliedStatus(status),
        );
      }
      // ADR 0007: the service may still be working on an earlier request with the same key.
      if (status === 409 && stepDeps.earlierMaybeApplied) {
        return fail(STEP_CONFLICT_COPY, true, [...extraLogs, answered]);
      }
      return fail(HTTP_COPY.refused(status), false, [...extraLogs, answered]);
    },
  };
}
