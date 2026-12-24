// Provider errors normalised across adapters (SPEC §7.4): `ProviderError { kind, retryable }`.
// Messages are fixed copy; nothing from the provider's response body (which can echo request
// content) and never the key is carried (D-117, D-118).

import {
  PROVIDER_LABELS,
  PROVIDER_SETTINGS_PHRASE,
  ProviderError,
  type ProviderId,
} from '@weir/schemas';

export const PROVIDER_ERROR_KINDS = [
  'rate_limit',
  'overloaded',
  'auth',
  'invalid_request',
  'timeout',
  'unknown',
] as const;
export type ProviderErrorKind = (typeof PROVIDER_ERROR_KINDS)[number];

/** What the adapter was doing: the key test call (D-117), a completion or an embedding. */
export type ProviderOperation = 'test' | 'complete' | 'embed';

const RETRYABLE: Readonly<Record<ProviderErrorKind, boolean>> = {
  rate_limit: true,
  overloaded: true,
  auth: false,
  invalid_request: false,
  timeout: true,
  unknown: true,
};

const REASON: Readonly<Record<ProviderErrorKind, string>> = {
  rate_limit: 'rate limited',
  overloaded: 'unavailable',
  auth: 'key refused',
  invalid_request: 'request refused',
  timeout: 'timed out',
  unknown: 'unexpected answer',
};

export interface ModelProviderErrorOptions {
  status?: number;
  cause?: unknown;
  /** Overrides the kind's default, e.g. an exhausted quota is a rate limit that will not clear. */
  retryable?: boolean;
  /** From the provider's `Retry-After` header. */
  retryAfterMs?: number;
  /** Defaults to `test` (the D-117 key test call). */
  operation?: ProviderOperation;
}

function messageFor(
  provider: ProviderId,
  kind: ProviderErrorKind,
  operation: ProviderOperation,
  retryable: boolean,
  status: number | undefined,
) {
  const label = PROVIDER_LABELS[provider];
  if (operation === 'test') {
    return kind === 'auth'
      ? 'The provider refused this key. Check it and try again.'
      : `${label} did not answer the test call (${REASON[kind]}). Try again in a moment.`;
  }
  const what = operation === 'embed' ? 'embedding request' : 'model request';
  switch (kind) {
    case 'auth':
      return `${label} refused the API key. Check it in ${PROVIDER_SETTINGS_PHRASE}.`;
    case 'rate_limit':
      return retryable
        ? `${label} is limiting requests right now. Try again in a moment.`
        : `${label} says the account is over its limit. Try again later or raise the limit with ${label}.`;
    case 'overloaded':
      return `${label} is unavailable right now. Try again in a moment.`;
    case 'timeout':
      return `${label} did not answer in time. Try again in a moment.`;
    case 'invalid_request':
      return `${label} rejected the ${what}${status ? ` (HTTP ${status})` : ''}.`;
    default:
      return `${label} sent an answer Weir could not read. Try again in a moment.`;
  }
}

/** A provider call failed. `detail` is safe to show to an admin. */
export class ModelProviderError extends ProviderError {
  readonly kind: ProviderErrorKind;
  readonly retryable: boolean;
  readonly provider: ProviderId;
  readonly operation: ProviderOperation;
  /** HTTP status when the provider answered. */
  readonly status: number | undefined;
  /** How long the provider asked us to wait, when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(
    provider: ProviderId,
    kind: ProviderErrorKind,
    options: ModelProviderErrorOptions = {},
  ) {
    const operation = options.operation ?? 'test';
    const retryable = options.retryable ?? RETRYABLE[kind];
    super(
      messageFor(provider, kind, operation, retryable, options.status),
      options.cause === undefined ? {} : { cause: options.cause },
    );
    this.kind = kind;
    this.retryable = retryable;
    this.provider = provider;
    this.operation = operation;
    this.status = options.status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** The error kind for an HTTP status from a provider. */
export function kindForStatus(status: number): ProviderErrorKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limit';
  if (status === 408) return 'timeout';
  if (status >= 500) return 'overloaded';
  if (status >= 400) return 'invalid_request';
  return 'unknown';
}

/**
 * `Retry-After` in milliseconds: delta-seconds or an HTTP date relative to `now`. Undefined when
 * absent or unreadable; capped at one hour so a hostile value cannot park a job for ever.
 */
export function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    ms = Math.round(Number(trimmed) * 1000);
  } else {
    const at = Date.parse(trimmed);
    if (Number.isNaN(at)) return undefined;
    ms = at - now.getTime();
  }
  return Math.min(Math.max(ms, 0), 3_600_000);
}

export const isModelProviderError = (value: unknown): value is ModelProviderError =>
  value instanceof ModelProviderError;
