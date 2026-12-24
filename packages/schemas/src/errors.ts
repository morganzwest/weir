// Typed domain errors (CONVENTIONS §5). Services throw these; the api error handler maps them to
// RFC 9457 problem details and server actions map them to `{ ok: false, error }`.
//
// They live in @weir/schemas rather than @weir/core so that every app (including the
// sandbox, which may not import core) and every package can throw and recognise them.
//
// `detail` is shown to API callers and console users: say what happened and what to do, in
// British English and sentence case, and never include personal data or secrets (golden rule 8).

import {
  type FieldIssue,
  type GatewayCheck,
  type ProblemDetails,
  problemType,
} from './problem-details';

export type WeirErrorCode =
  | 'unauthorized'
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'validation_failed'
  | 'gateway_blocked'
  | 'rate_limited'
  | 'provider_error'
  | 'sandbox_error';

export type WeirErrorOptions = {
  /** The underlying error. Logged server-side; never sent to clients. */
  cause?: unknown;
};

export abstract class WeirError extends Error {
  abstract readonly code: WeirErrorCode;
  abstract readonly httpStatus: number;
  /** Short, stable summary of the problem type (RFC 9457 `title`). */
  abstract readonly title: string;
  readonly detail: string;

  constructor(detail: string, options: WeirErrorOptions = {}) {
    super(detail, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.detail = detail;
  }

  /** RFC 9457 body for this error. Subclasses add their extension members. */
  toProblemDetails(): ProblemDetails {
    return {
      type: problemType(this.code),
      title: this.title,
      status: this.httpStatus,
      detail: this.detail,
      code: this.code,
    };
  }
}

/**
 * The request carries no valid credentials: no API key, an unknown or wrong one, or one that was
 * revoked or has expired (D-86). The api adds the `WWW-Authenticate` header.
 */
export class Unauthorized extends WeirError {
  readonly code = 'unauthorized';
  readonly httpStatus = 401;
  readonly title = 'Unauthorized';
}

/** The resource does not exist or belongs to another tenant (never reveal which). */
export class NotFound extends WeirError {
  readonly code = 'not_found';
  readonly httpStatus = 404;
  readonly title = 'Not found';
}

/** The caller is authenticated but lacks the role or scope for this action. */
export class Forbidden extends WeirError {
  readonly code = 'forbidden';
  readonly httpStatus = 403;
  readonly title = 'Forbidden';
}

/** The action conflicts with the current state (duplicate name, stale version, already decided). */
export class Conflict extends WeirError {
  readonly code = 'conflict';
  readonly httpStatus = 409;
  readonly title = 'Conflict';
}

/** Input is well formed but breaks a rule (schema, range, business rule). */
export class ValidationFailed extends WeirError {
  readonly code = 'validation_failed';
  readonly httpStatus = 422;
  readonly title = 'Validation failed';
  readonly issues: readonly FieldIssue[];

  constructor(detail: string, issues: readonly FieldIssue[] = [], options?: WeirErrorOptions) {
    super(detail, options);
    this.issues = issues;
  }

  override toProblemDetails(): ProblemDetails {
    const body = super.toProblemDetails();
    return this.issues.length > 0 ? { ...body, errors: [...this.issues] } : body;
  }
}

export type GatewayBlockedOptions = WeirErrorOptions & {
  /** The stored blocked event (FR-24), so clients can look it up (D-87). */
  eventId?: string;
  /** The accepted event this one duplicates, when Idempotency refused it (FR-22 #8). */
  duplicateOf?: string | null;
};

/** The gateway blocked an event (FR-22). `checks` holds every check result, in order. */
export class GatewayBlocked extends WeirError {
  readonly code = 'gateway_blocked';
  readonly httpStatus = 422;
  readonly title = 'Event blocked';
  readonly checks: readonly GatewayCheck[];
  readonly eventId: string | undefined;
  readonly duplicateOf: string | undefined;

  constructor(
    detail: string,
    checks: readonly GatewayCheck[],
    options: GatewayBlockedOptions = {},
  ) {
    const { eventId, duplicateOf, ...rest } = options;
    super(detail, rest);
    this.checks = checks;
    this.eventId = eventId;
    this.duplicateOf = duplicateOf ?? undefined;
  }

  override toProblemDetails(): ProblemDetails {
    return {
      ...super.toProblemDetails(),
      checks: [...this.checks],
      ...(this.eventId === undefined ? {} : { eventId: this.eventId }),
      ...(this.duplicateOf === undefined ? {} : { duplicateOf: this.duplicateOf }),
    };
  }
}

export type RateLimitedOptions = WeirErrorOptions & {
  /** The stored blocked event (FR-24, D-87). */
  eventId?: string;
};

/**
 * The gateway's Rate limit check blocked an event (FR-22 #5, D-131). Like {@link GatewayBlocked}
 * it carries every check and the stored event, but answers 429 so clients back off: the api sends
 * `Retry-After` with `retryAfter` seconds.
 */
export class RateLimited extends WeirError {
  readonly code = 'rate_limited';
  readonly httpStatus = 429;
  readonly title = 'Too many requests';
  readonly checks: readonly GatewayCheck[];
  readonly eventId: string | undefined;
  /** Whole seconds, at least 1, until the event would pass the check. */
  readonly retryAfter: number;

  constructor(
    detail: string,
    checks: readonly GatewayCheck[],
    retryAfter: number,
    options: RateLimitedOptions = {},
  ) {
    const { eventId, ...rest } = options;
    super(detail, rest);
    this.checks = checks;
    this.eventId = eventId;
    this.retryAfter = Math.max(1, Math.ceil(retryAfter));
  }

  override toProblemDetails(): ProblemDetails {
    return {
      ...super.toProblemDetails(),
      checks: [...this.checks],
      retryAfter: this.retryAfter,
      ...(this.eventId === undefined ? {} : { eventId: this.eventId }),
    };
  }
}

/** A model provider call failed (auth, quota, timeout, bad response). */
export class ProviderError extends WeirError {
  readonly code = 'provider_error';
  readonly httpStatus = 502;
  readonly title = 'Model provider error';
}

/** A code step failed in the sandbox (compile error, timeout, memory limit, thrown error). */
export class SandboxError extends WeirError {
  readonly code = 'sandbox_error';
  readonly httpStatus = 500;
  readonly title = 'Code step failed';
}

export const isWeirError = (value: unknown): value is WeirError => value instanceof WeirError;
