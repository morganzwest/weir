import { randomBytes } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { CAPABILITY_CALLBACK_PATH, CAPABILITY_SECRET_MIN_LENGTH } from '@weir/engine';
import { SANDBOX_SECRET_MIN_LENGTH } from '@weir/schemas';
import { z } from 'zod';

const configSchema = z.object({
  NODE_ENV: z.string().optional(),
  DATABASE_URL: z
    .string({ error: 'DATABASE_URL is required (see .env.example).' })
    .min(1, 'DATABASE_URL is required (see .env.example).'),
  ENGINE_HEALTH_HOST: z.string().min(1).default('127.0.0.1'),
  ENGINE_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).default(3002),
  // Seconds pg-boss waits for active jobs on SIGTERM before stopping anyway.
  ENGINE_SHUTDOWN_TIMEOUT_S: z.coerce.number().int().min(1).max(300).default(30),
  // run.advance jobs (one step each) this process works at once (D-104).
  ENGINE_RUN_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(8),
  // D-325: Shadow replays (agent.shadow_run) this process works at once.
  ENGINE_SHADOW_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
  // Code steps (SPEC §7.5, D-100, D-108): where the sandbox listens and the secret it expects.
  SANDBOX_URL: z.url({ protocol: /^https?$/ }).default('http://127.0.0.1:8080'),
  SANDBOX_SECRET: z
    .string({ error: 'SANDBOX_SECRET is required (see .env.example).' })
    .min(
      SANDBOX_SECRET_MIN_LENGTH,
      `SANDBOX_SECRET must be at least ${SANDBOX_SECRET_MIN_LENGTH} characters`,
    ),
  // Capability callback server for weir.fetch: listen address, and the URL the sandbox uses.
  ENGINE_CALLBACK_HOST: z.string().min(1).default('127.0.0.1'),
  ENGINE_CALLBACK_PORT: z.coerce.number().int().min(1).max(65_535).default(3003),
  ENGINE_CALLBACK_URL: z.url({ protocol: /^https?$/ }).optional(),
  // Signs capability tokens; shared by every engine replica and never given to the sandbox.
  ENGINE_CAPABILITY_SECRET: z
    .string()
    .min(
      CAPABILITY_SECRET_MIN_LENGTH,
      `ENGINE_CAPABILITY_SECRET must be at least ${CAPABILITY_SECRET_MIN_LENGTH} characters`,
    )
    .optional(),
});

export type EngineConfig = {
  databaseUrl: string;
  healthHost: string;
  healthPort: number;
  shutdownTimeoutMs: number;
  runConcurrency: number;
  shadowConcurrency: number;
  sandboxUrl: string;
  sandboxSecret: string;
  callbackHost: string;
  callbackPort: number;
  callbackUrl: string;
  /** From ENGINE_CAPABILITY_SECRET; a random per-process key outside production when unset. */
  capabilitySecret: string;
};

const CALLBACK_HOST_INVALID =
  'ENGINE_CALLBACK_HOST does not form a valid callback URL; set ENGINE_CALLBACK_URL.';

/**
 * The URL the sandbox calls back on when ENGINE_CALLBACK_URL is unset: a wildcard listen address
 * ('0.0.0.0' or '::') is reached on loopback, IPv6 literals are bracketed, and anything that does
 * not form a URL with this port and path is refused here rather than on the first code step.
 */
function defaultCallbackUrl(listenHost: string, port: number): string {
  const bare = listenHost.replace(/^\[(.*)\]$/, '$1');
  const host =
    bare === '0.0.0.0' || bare === '::' ? '127.0.0.1' : isIPv6(bare) ? `[${bare}]` : bare;
  const text = `http://${host}:${port}${CAPABILITY_CALLBACK_PATH}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(CALLBACK_HOST_INVALID);
  }
  // URL drops the scheme's default port.
  if (url.port !== (port === 80 ? '' : String(port)) || url.pathname !== CAPABILITY_CALLBACK_PATH) {
    throw new Error(CALLBACK_HOST_INVALID);
  }
  return text;
}

/** Reads and validates the engine settings from the environment (documented in .env.example). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const parsed = configSchema.parse(env);
  if (!parsed.ENGINE_CAPABILITY_SECRET && parsed.NODE_ENV === 'production') {
    // Replicas must verify each other's tokens (the sandbox may call back to any of them).
    throw new Error('ENGINE_CAPABILITY_SECRET is required in production (see .env.example).');
  }
  const callbackUrl =
    parsed.ENGINE_CALLBACK_URL ??
    defaultCallbackUrl(parsed.ENGINE_CALLBACK_HOST, parsed.ENGINE_CALLBACK_PORT);
  return {
    databaseUrl: parsed.DATABASE_URL,
    healthHost: parsed.ENGINE_HEALTH_HOST,
    healthPort: parsed.ENGINE_HEALTH_PORT,
    shutdownTimeoutMs: parsed.ENGINE_SHUTDOWN_TIMEOUT_S * 1000,
    runConcurrency: parsed.ENGINE_RUN_CONCURRENCY,
    shadowConcurrency: parsed.ENGINE_SHADOW_CONCURRENCY,
    sandboxUrl: parsed.SANDBOX_URL,
    sandboxSecret: parsed.SANDBOX_SECRET,
    callbackHost: parsed.ENGINE_CALLBACK_HOST,
    callbackPort: parsed.ENGINE_CALLBACK_PORT,
    callbackUrl,
    capabilitySecret: parsed.ENGINE_CAPABILITY_SECRET ?? randomBytes(32).toString('hex'),
  };
}
