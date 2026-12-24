// Failures of an MCP connection (T7.10). Messages are fixed copy that names hosts, statuses and
// tool names only: never a token, an argument value or the server's own words, which may contain
// personal data. `retryable` says whether trying the same call again later can help.

export type McpErrorCode =
  /** The URL is not allowed (scheme, credentials, or an address the guard refuses). */
  | 'blocked_address'
  | 'invalid_url'
  | 'dns'
  | 'timeout'
  | 'network'
  | 'too_large'
  | 'aborted'
  /** The server refused the credentials (401 or 403), or the token endpoint did. */
  | 'auth'
  /** Any other unexpected HTTP status. */
  | 'http_status'
  /** The answer is not valid MCP (JSON-RPC) or names an unsupported protocol version. */
  | 'protocol'
  /** The server answered the JSON-RPC call with an error. */
  | 'rpc_error'
  /** The tool ran and reported an error (`isError: true`). */
  | 'tool_error';

export class McpError extends Error {
  override readonly name = 'McpError';
  readonly code: McpErrorCode;
  readonly retryable: boolean;
  /** HTTP status, when the failure is one. */
  readonly status: number | undefined;
  /** True when the request may have reached the server (a repeat could apply twice). */
  readonly maybeApplied: boolean;

  constructor(
    code: McpErrorCode,
    message: string,
    options: { retryable: boolean; status?: number; maybeApplied?: boolean; cause?: unknown },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable;
    this.status = options.status;
    this.maybeApplied = options.maybeApplied ?? false;
  }
}

export const isMcpError = (error: unknown): error is McpError => error instanceof McpError;
