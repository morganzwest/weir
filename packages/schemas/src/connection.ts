// Connections (SPEC §10 `connections`, §6.3 http `connectionId`, SEC-03, D-17, D-106): a stored base
// URL plus credentials (headers) that HTTP steps and `weir.fetch` use. The base URL is shown and
// checked in plain text; the headers are secret and stored only sealed by the vault (`config_enc`).
// Shared by the core service (create, list), the engine's HTTP handler and the console (T7.6).

import { z } from 'zod';
import { typeIdString } from './event';

/** v1 has one kind: an HTTPS API reached by HTTP steps and code steps (D-17). */
export const CONNECTION_KINDS = ['http'] as const;
export type ConnectionKind = (typeof CONNECTION_KINDS)[number];

export const CONNECTION_LIMITS = {
  nameMin: 3,
  nameMax: 100,
  baseUrlMax: 2000,
  maxHeaders: 10,
  headerValueMax: 4000,
} as const;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;

/**
 * Headers Weir sets itself, so neither a connection nor a step may: framing and hop-by-hop
 * headers, and the side-effect key (SPEC §7.3).
 */
export const RESERVED_HEADERS = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-connection',
  'idempotency-key',
] as const;

/** Why a header name cannot be used, or null. Shared with the http step's header check. */
export function reservedHeaderProblem(name: string): string | null {
  return (RESERVED_HEADERS as readonly string[]).includes(name.toLowerCase())
    ? `Weir sets the ${name} header itself.`
    : null;
}

/**
 * Normalises and checks a connection base URL: `https://`, a dotted host name, optional port and
 * path; no user info, query or fragment. Returns the normalised URL (no trailing slash except for
 * the root) or a problem message.
 */
export function parseConnectionBaseUrl(
  value: string,
): { ok: true; baseUrl: string } | { ok: false; detail: string } {
  const problem = {
    ok: false as const,
    detail: 'Use an https URL such as https://api.example.com.',
  };
  if (!value.startsWith('https://') || value.length > CONNECTION_LIMITS.baseUrlMax) return problem;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return problem;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return problem;
  if (!url.hostname.includes('.') || url.hostname.endsWith('.')) return problem;
  if (url.search !== '' || url.hash !== '' || value.includes('?') || value.includes('#')) {
    return { ok: false, detail: 'A base URL has no query or fragment.' };
  }
  const path = url.pathname.replace(/\/+$/, '');
  return { ok: true, baseUrl: `${url.origin}${path}` };
}

/**
 * True when `url` is inside the connection's base URL: same scheme, host and port, and a path at or
 * below the base path. Credentials only ever go to the host they belong to (D-98, D-106).
 */
export function isUrlInsideBase(url: URL, baseUrl: string): boolean {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol !== base.protocol || url.host !== base.host) return false;
  const basePath = base.pathname.replace(/\/+$/, '');
  return basePath === '' || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
}

/**
 * True when the path below the connection's base URL holds an encoded `/` or `\` (`%2F`, `%5C`,
 * any case). URL parsing keeps them encoded, so `isUrlInsideBase` sees `/v1/..%2Fadmin` as inside
 * `/v1`, but many services decode them before routing and would resolve the `..` (D-113).
 */
export function hasEncodedPathSeparator(url: URL, baseUrl: string): boolean {
  let basePath = '';
  try {
    basePath = new URL(baseUrl).pathname.replace(/\/+$/, '');
  } catch {
    // An unreadable base checks the whole path.
  }
  const rest = url.pathname.startsWith(basePath)
    ? url.pathname.slice(basePath.length)
    : url.pathname;
  return /%(2f|5c)/i.test(rest);
}

const headerValue = z
  .string()
  .min(1, 'Enter a value for the header.')
  .max(CONNECTION_LIMITS.headerValueMax, 'Header values are at most 4,000 characters.')
  // CR, LF and NUL would let a value add headers of its own (header injection).
  .refine((value) => !/[\r\n\0]/.test(value), 'Header values are one line of text.');

/** The secret part of a connection: sent as headers on every request through it. */
export const connectionSecretSchema = z.strictObject({
  headers: z.record(z.string(), headerValue).superRefine((headers, ctx) => {
    const names = Object.keys(headers);
    if (names.length > CONNECTION_LIMITS.maxHeaders) {
      ctx.addIssue({ code: 'custom', message: 'At most 10 headers.' });
    }
    const seen = new Set<string>();
    for (const name of names) {
      const problem = !HEADER_NAME.test(name)
        ? 'Header names are letters, digits and - only'
        : seen.has(name.toLowerCase())
          ? 'Each header once.'
          : reservedHeaderProblem(name);
      seen.add(name.toLowerCase());
      if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [name] });
    }
  }),
});
export type ConnectionSecret = z.infer<typeof connectionSecretSchema>;

export const connectionNameSchema = z
  .string()
  .trim()
  .min(CONNECTION_LIMITS.nameMin, 'Name the connection so builders can recognise it.')
  .max(CONNECTION_LIMITS.nameMax, `Use at most ${CONNECTION_LIMITS.nameMax} characters.`);

export const connectionBaseUrlSchema = z.string().transform((value, ctx) => {
  const parsed = parseConnectionBaseUrl(value.trim());
  if (parsed.ok) return parsed.baseUrl;
  ctx.addIssue({ code: 'custom', message: parsed.detail });
  return z.NEVER;
});

/** The add-connection form (T7.6) and the seed (T4.6). */
export const createConnectionSchema = z.strictObject({
  name: connectionNameSchema,
  kind: z.enum(CONNECTION_KINDS).default('http'),
  baseUrl: connectionBaseUrlSchema,
  headers: connectionSecretSchema.shape.headers.default({}),
});
export type CreateConnectionInput = z.input<typeof createConnectionSchema>;
export type CreateConnection = z.output<typeof createConnectionSchema>;

/**
 * The vault purpose a connection's credentials are sealed for (D-106): binds the sealed value to
 * the row, so it cannot be copied onto another connection.
 */
export const connectionSecretPurpose = (connectionId: string): string =>
  `connection:${connectionId}`;

/** A connection as lists and pickers show it. Never includes header values. */
export const connectionSummarySchema = z.object({
  id: typeIdString('conn'),
  workspaceId: typeIdString('ws'),
  kind: z.enum(CONNECTION_KINDS),
  name: z.string(),
  baseUrl: z.string(),
  /** Header names only, for example `Authorization`, so people can tell what is stored. */
  headerNames: z.array(z.string()),
  createdAt: z.string(),
  createdBy: typeIdString('usr').nullable(),
});
export type ConnectionSummary = z.infer<typeof connectionSummarySchema>;
