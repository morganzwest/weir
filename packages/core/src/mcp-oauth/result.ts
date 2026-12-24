// OAuth error responses of the workspace MCP server's authorisation server (RFC 6749 §5.2, RFC 7591
// §3.2.2, RFC 8707 §2, D-264). The api renders them as `{ error, error_description }`; the
// descriptions never name a person, a tenant or a secret.

export type McpOAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'invalid_scope'
  | 'invalid_target'
  | 'invalid_redirect_uri'
  | 'invalid_client_metadata'
  | 'access_denied'
  | 'unsupported_response_type'
  | 'server_error';

export interface McpOAuthError {
  error: McpOAuthErrorCode;
  description: string;
  /** 401 for client authentication failures (RFC 6749 §5.2), else 400. */
  status: 400 | 401;
}

export type McpOAuthResult<T> = { ok: true; value: T } | { ok: false; error: McpOAuthError };

export const oauthError = (
  error: McpOAuthErrorCode,
  description: string,
  status: 400 | 401 = 400,
): { ok: false; error: McpOAuthError } => ({ ok: false, error: { error, description, status } });
