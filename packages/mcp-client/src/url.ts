// The URL of a remote MCP server (T7.10, SSRF guard): https only, no credentials in the URL, no
// fragment, and a host that is not an address the guard refuses. With the development flag
// (WEIR_MCP_ALLOW_PRIVATE=true) http and localhost are accepted too. Host names are checked
// again at connect time (every resolved address, pinned for the socket), so DNS rebinding cannot
// reach an internal service either.

import { isIP } from 'node:net';
import { isAllowedMcpAddress } from './address';

export const MCP_URL_MAX = 2000;

export const MCP_URL_COPY = {
  invalid: 'Enter the full URL of the MCP server, for example https://mcp.example.com/mcp.',
  https: 'MCP servers must use https.',
  credentials: 'Put credentials in the authentication fields, not in the URL.',
  fragment: 'Remove the # part of the URL.',
  tooLong: `URLs can be at most ${MCP_URL_MAX} characters.`,
  blocked: (host: string) =>
    `${host} is not a public internet address, so Weir can't connect to it.`,
} as const;

/** True when the development flag allows private addresses (never set in production). */
export function mcpAllowPrivateFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return env.WEIR_MCP_ALLOW_PRIVATE === 'true';
}

const bare = (hostname: string) => hostname.replace(/^\[(.*)\]$/, '$1');

export interface McpUrlProblem {
  code: 'invalid_url' | 'blocked_address';
  message: string;
}

/** What is wrong with `raw` as an MCP server URL, or null. Does not resolve host names. */
export function checkMcpUrl(raw: string, options: { allowPrivate: boolean }): McpUrlProblem | null {
  const invalid = (message: string): McpUrlProblem => ({ code: 'invalid_url', message });
  const blocked = (host: string): McpUrlProblem => ({
    code: 'blocked_address',
    message: MCP_URL_COPY.blocked(host),
  });
  const text = raw.trim();
  if (text.length > MCP_URL_MAX) return invalid(MCP_URL_COPY.tooLong);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return invalid(MCP_URL_COPY.invalid);
  }
  if (url.protocol !== 'https:' && !(options.allowPrivate && url.protocol === 'http:')) {
    return invalid(url.protocol === 'http:' ? MCP_URL_COPY.https : MCP_URL_COPY.invalid);
  }
  if (url.username !== '' || url.password !== '') return invalid(MCP_URL_COPY.credentials);
  if (url.hash !== '' || text.includes('#')) return invalid(MCP_URL_COPY.fragment);
  const host = bare(url.hostname).toLowerCase();
  if (host === '') return invalid(MCP_URL_COPY.invalid);
  if (isIP(host)) return isAllowedMcpAddress(host, options.allowPrivate) ? null : blocked(host);
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return options.allowPrivate ? null : blocked(host);
  }
  if (host.endsWith('.internal') || host === 'metadata' || host.startsWith('metadata.')) {
    return blocked(host);
  }
  return null;
}

/** Why `raw` cannot be an MCP server URL (fixed copy), or null. */
export const mcpUrlProblem = (raw: string, options: { allowPrivate: boolean }): string | null =>
  checkMcpUrl(raw, options)?.message ?? null;

/** The normalised URL text (as `new URL` prints it), or throws when there is a problem. */
export function normaliseMcpUrl(raw: string, options: { allowPrivate: boolean }): string {
  const problem = mcpUrlProblem(raw, options);
  if (problem) throw new Error(problem);
  return new URL(raw.trim()).toString();
}
