import { z } from 'zod';

const configSchema = z.object({
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
  // Seconds to wait for in-flight requests on SIGTERM before exiting anyway.
  API_SHUTDOWN_TIMEOUT_S: z.coerce.number().int().min(1).max(300).default(10),
  // Console origin and session secret shared with apps/console: the live stream accepts the console's
  // session cookie (D-90). Without both, only API keys can open streams.
  BETTER_AUTH_URL: z.url().optional(),
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  // Live stream limits per api process (D-90).
  API_STREAM_MAX: z.coerce.number().int().min(1).max(100_000).default(10_000),
  API_STREAM_MAX_PER_PRINCIPAL: z.coerce.number().int().min(1).max(1_000).default(25),
  // Server URL in the OpenAPI document (D-161); the same variable the console's examples use.
  WEIR_PUBLIC_API_URL: z.url().optional(),
  WEIR_DOMAIN: z.string().min(1).optional(),
  // The console's public origin: the consent screen of the workspace MCP server's OAuth (D-263).
  // Defaults to BETTER_AUTH_URL, then https://app.$WEIR_DOMAIN; with none, OAuth is off.
  WEIR_CONSOLE_URL: z.url().optional(),
  // Weir's HubSpot app (D-313): its client secret signs the app's webhooks and workflow action
  // calls. Unset: those routes answer 404 (per-connection webhooks, D-238, keep working).
  WEIR_HUBSPOT_CLIENT_SECRET: z.string().trim().max(200).optional(),
  // Build version (the image tag) the MCP server reports in serverInfo (D-193).
  WEIR_VERSION: z.string().trim().min(1).max(64).default('1.0.0'),
});

export type ApiConfig = {
  host: string;
  port: number;
  shutdownTimeoutMs: number;
  /** Session cookies on the live stream; null when BETTER_AUTH_URL or _SECRET is unset. */
  sessionAuth: { baseUrl: string; secret: string } | null;
  streams: { total: number; perPrincipal: number };
  /** Public base URL of the API, without a trailing slash. */
  publicUrl: string;
  /** Build version, for the MCP server's serverInfo. */
  version: string;
  /** The console's public origin (OAuth consent screen, D-263); null turns MCP OAuth off. */
  consoleUrl: string | null;
  /** D-313: the HubSpot app's client secret; null when unset. Never logged. */
  hubspotClientSecret: string | null;
};

/** A wildcard bind address is not a URL a client can call: advertise loopback instead (D-185). */
function reachableHost(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '[::]') return '127.0.0.1';
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/** Reads and validates the api settings from the environment (documented in .env.example). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const parsed = configSchema.parse(env);
  return {
    host: parsed.API_HOST,
    port: parsed.API_PORT,
    shutdownTimeoutMs: parsed.API_SHUTDOWN_TIMEOUT_S * 1000,
    sessionAuth:
      parsed.BETTER_AUTH_URL && parsed.BETTER_AUTH_SECRET
        ? { baseUrl: parsed.BETTER_AUTH_URL, secret: parsed.BETTER_AUTH_SECRET }
        : null,
    streams: { total: parsed.API_STREAM_MAX, perPrincipal: parsed.API_STREAM_MAX_PER_PRINCIPAL },
    publicUrl: (
      parsed.WEIR_PUBLIC_API_URL ??
      (parsed.WEIR_DOMAIN
        ? `https://api.${parsed.WEIR_DOMAIN}`
        : `http://${reachableHost(parsed.API_HOST)}:${parsed.API_PORT}`)
    ).replace(/\/+$/, ''),
    version: parsed.WEIR_VERSION,
    consoleUrl:
      (
        parsed.WEIR_CONSOLE_URL ??
        parsed.BETTER_AUTH_URL ??
        (parsed.WEIR_DOMAIN ? `https://app.${parsed.WEIR_DOMAIN}` : null)
      )?.replace(/\/+$/, '') ?? null,
    hubspotClientSecret: parsed.WEIR_HUBSPOT_CLIENT_SECRET || null,
  };
}
