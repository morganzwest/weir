// The one HTTP call both clients make: JSON over https with a time limit, no redirects, and a
// bounded response. Errors carry a code and the status, never the response body or a header value,
// so a token or a guest's words can never reach a log line through them.

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface CallOptions {
  /** Defaults to the global fetch. */
  fetch?: FetchLike;
  /** Cancels the call (an engine job's signal). */
  signal?: AbortSignal;
  /** Defaults to 15 seconds. */
  timeoutMs?: number;
}

export type HttpErrorCode =
  /** 401: the credential was refused. */
  | 'unauthorized'
  /** 403: the credential lacks a permission (HubSpot: a scope). */
  | 'forbidden'
  | 'not_found'
  /** 429. */
  | 'rate_limited'
  /** 5xx, a timeout or a network failure: worth trying again later. */
  | 'unavailable'
  /** Any other 4xx: the request itself is wrong. */
  | 'rejected';

export class IntegrationHttpError extends Error {
  override readonly name = 'IntegrationHttpError';
  readonly code: HttpErrorCode;
  readonly status: number | null;
  /** Seconds the server asked to wait (429 `Retry-After`), when given. */
  readonly retryAfterSeconds: number | null;
  /** HubSpot's missing scope, when a 403 named one. */
  readonly missingScope: string | null;

  constructor(
    code: HttpErrorCode,
    message: string,
    extra: {
      status?: number | null;
      retryAfterSeconds?: number | null;
      missingScope?: string | null;
      cause?: unknown;
    } = {},
  ) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.code = code;
    this.status = extra.status ?? null;
    this.retryAfterSeconds = extra.retryAfterSeconds ?? null;
    this.missingScope = extra.missingScope ?? null;
  }

  /** Worth retrying later without a change by a person. */
  get retryable(): boolean {
    return this.code === 'rate_limited' || this.code === 'unavailable';
  }
}

const MAX_RESPONSE_CHARS = 2 * 1024 * 1024;

function codeOf(status: number): HttpErrorCode {
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'unavailable';
  return 'rejected';
}

function retryAfter(response: Response): number | null {
  const value = Number(response.headers.get('retry-after'));
  return Number.isFinite(value) && value > 0 ? Math.min(value, 3600) : null;
}

/** HubSpot names a missing scope in `errors[].context.requiredScopes` of a 403 body. */
function missingScopeOf(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return null;
  for (const error of errors) {
    const scopes = (error as { context?: { requiredScopes?: unknown } })?.context?.requiredScopes;
    if (Array.isArray(scopes) && typeof scopes[0] === 'string') return scopes[0].slice(0, 100);
  }
  return null;
}

export interface JsonRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as `application/x-www-form-urlencoded` instead (OAuth token endpoints, D-242). */
  form?: Record<string, string>;
}

function bodyOf(request: JsonRequest): { contentType: string; body: string } | null {
  if (request.form) {
    return {
      contentType: 'application/x-www-form-urlencoded;charset=utf-8',
      body: new URLSearchParams(request.form).toString(),
    };
  }
  if (request.body === undefined) return null;
  return { contentType: 'application/json', body: JSON.stringify(request.body) };
}

/** Sends `request` and returns the parsed JSON body (null for an empty one). */
export async function callJson(
  request: JsonRequest,
  label: string,
  options: CallOptions = {},
): Promise<unknown> {
  const doFetch = options.fetch ?? (globalThis.fetch as FetchLike);
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const payload = bodyOf(request);
  let response: Response;
  try {
    response = await doFetch(request.url, {
      method: request.method,
      headers: {
        accept: 'application/json',
        ...(payload ? { 'content-type': payload.contentType } : {}),
        ...request.headers,
      },
      ...(payload ? { body: payload.body } : {}),
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new IntegrationHttpError('unavailable', `${label} could not be reached.`, {
      cause: error,
    });
  }
  const text = (await response.text().catch(() => '')).slice(0, MAX_RESPONSE_CHARS);
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  if (response.status >= 300) {
    // A redirect is never followed: a webhook or API that moved is a configuration problem.
    const code = response.status < 400 ? 'rejected' : codeOf(response.status);
    throw new IntegrationHttpError(code, `${label} answered HTTP ${response.status}.`, {
      status: response.status,
      retryAfterSeconds: retryAfter(response),
      missingScope: response.status === 403 ? missingScopeOf(body) : null,
    });
  }
  return body;
}
