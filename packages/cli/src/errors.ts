// Exit codes and how errors become them (the plan's exit code table). Every failure the CLI
// reports is a CliError with one of these codes; anything else is a bug (exit 1).

import { isWeirApiError, WeirSdkError } from '@weirlabs/sdk';

export const EXIT = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  notSignedIn: 3,
  notAllowed: 4,
  notFound: 5,
  invalid: 6,
  differences: 7,
  runFailed: 8,
  timedOut: 9,
  unavailable: 10,
  interrupted: 130,
} as const;
export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** A failure the person can act on: a message for stderr and the exit code. */
export class CliError extends Error {
  override readonly name = 'CliError';
  readonly exitCode: ExitCode;
  /** Extra lines printed under the message, indented. */
  readonly details: readonly string[];
  readonly traceId: string | undefined;

  constructor(
    exitCode: ExitCode,
    message: string,
    options: { details?: readonly string[]; traceId?: string | undefined } = {},
  ) {
    super(message);
    this.exitCode = exitCode;
    this.details = options.details ?? [];
    this.traceId = options.traceId;
  }
}

export const usageError = (message: string): CliError => new CliError(EXIT.usage, message);

/** The exit code for an HTTP status from the API. */
export function exitForStatus(status: number): ExitCode {
  if (status === 401) return EXIT.notSignedIn;
  if (status === 403) return EXIT.notAllowed;
  if (status === 404) return EXIT.notFound;
  if (status === 409) return EXIT.differences;
  if (status === 400 || status === 422) return EXIT.invalid;
  if (status === 429 || status >= 500) return EXIT.unavailable;
  return EXIT.unexpected;
}

/** True for the network failures fetch throws (DNS, refused, reset, TLS). */
function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError && /fetch failed|network|ECONN|ENOTFOUND/i.test(error.message);
}

/** Turns anything thrown into a CliError, so main() can print it and exit with its code. */
export function toCliError(error: unknown, context: { host?: string } = {}): CliError {
  if (error instanceof CliError) return error;
  if (isWeirApiError(error)) {
    const details: string[] = [];
    for (const issue of error.errors) details.push(`${issue.path}: ${issue.message}`);
    for (const check of error.problem.checks ?? []) {
      if (!check.ok) details.push(`${check.k}: ${check.d ?? 'failed'}`);
    }
    let message = error.detail ?? error.title;
    if (error.status === 401) message = `${message} Run weir login to sign in again.`;
    if (error.status === 429 || error.status >= 500) {
      message = `Weir is unavailable (${error.status}): ${message}`;
    }
    return new CliError(exitForStatus(error.status), message, {
      details,
      traceId: error.traceId,
    });
  }
  if (error instanceof WeirSdkError) {
    if (/did not finish in time/.test(error.message)) {
      return new CliError(EXIT.timedOut, error.message);
    }
    return new CliError(EXIT.invalid, error.message);
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new CliError(EXIT.interrupted, 'Interrupted.');
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return new CliError(EXIT.unavailable, 'Weir did not answer in time. Try again.');
  }
  if (isNetworkError(error)) {
    const where = context.host ? ` ${context.host}` : ' Weir';
    return new CliError(EXIT.unavailable, `Could not reach${where}. Check your connection.`);
  }
  const message = error instanceof Error ? error.message : String(error);
  return new CliError(EXIT.unexpected, `Unexpected error: ${message}`);
}
