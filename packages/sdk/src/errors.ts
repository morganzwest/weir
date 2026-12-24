// Errors the SDK throws. API errors carry the RFC 9457 problem details the API returns (SPEC §8).

/** A flow written with the SDK that cannot become a definition (thrown by `toDefinition()`). */
export class WeirSdkError extends Error {
  override readonly name = 'WeirSdkError';
}

/** One field problem of a 400 or 422 (`errors` in the problem details). */
export interface ProblemFieldIssue {
  path: string;
  message: string;
}

/** A gateway check result (`checks` on a blocked event). */
export interface ProblemCheck {
  k: string;
  ok: boolean;
  d?: string;
  [key: string]: unknown;
}

/** RFC 9457 problem details as the Weir API sends them. */
export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  code?: string;
  errors?: ProblemFieldIssue[];
  checks?: ProblemCheck[];
  traceId?: string;
  eventId?: string;
  duplicateOf?: string;
  retryAfter?: number;
  [key: string]: unknown;
}

/** The API answered with an error status. `problem` is the full problem details body. */
export class WeirApiError extends Error {
  override readonly name = 'WeirApiError';
  readonly status: number;
  readonly code: string;
  readonly type: string;
  readonly title: string;
  readonly detail: string | undefined;
  readonly traceId: string | undefined;
  /** Seconds to wait before trying again (429 and 503), from `Retry-After`. */
  readonly retryAfter: number | undefined;
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails, retryAfter?: number) {
    super(problem.detail ?? problem.title);
    this.problem = problem;
    this.status = problem.status;
    this.code = problem.code ?? 'error';
    this.type = problem.type;
    this.title = problem.title;
    this.detail = problem.detail;
    this.traceId = problem.traceId;
    this.retryAfter = retryAfter ?? problem.retryAfter;
  }

  /** Field problems of a 400 or 422, if any. */
  get errors(): ProblemFieldIssue[] {
    return this.problem.errors ?? [];
  }
}

export const isWeirApiError = (error: unknown): error is WeirApiError =>
  error instanceof WeirApiError;
