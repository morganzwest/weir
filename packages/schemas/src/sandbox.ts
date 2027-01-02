// Code sandbox protocol (SPEC §7.5, SEC-05, D-62, D-100): the request the engine posts to
// `sandbox:8080/execute`, the result the sandbox returns, and the capability callback the sandbox
// makes to the engine when code calls `weir.fetch(connectionId, req)`.
//
//   engine  --POST /execute, Authorization: Bearer <SANDBOX_SECRET>-->  sandbox
//   sandbox --POST <capability.callbackUrl>, Authorization: Bearer <capability.token>-->  engine
//
// The shared secret authenticates the engine to the sandbox. The capability token is minted by the
// engine for one step attempt and scoped to that step's allowed connections; the sandbox never sees
// connection credentials, and code can only name a connection and a path relative to it, so it can
// never send a connection's credentials to a host of its choosing.

import { z } from 'zod';

/** Route the engine posts code steps to. */
export const SANDBOX_EXECUTE_PATH = '/execute';
/** Shortest accepted shared secret (the engine and sandbox read it from `SANDBOX_SECRET`). */
export const SANDBOX_SECRET_MIN_LENGTH = 32;

/** SPEC §7.5 and the code node cfg: `timeoutMs ≤ 10000`. */
export const SANDBOX_TIMEOUT_MAX_MS = 10_000;
export const SANDBOX_TIMEOUT_DEFAULT_MS = 10_000;
/** SPEC §7.5: `memoryMb: 128`. isolated-vm refuses less than 8. */
export const SANDBOX_MEMORY_MAX_MB = 128;
export const SANDBOX_MEMORY_MIN_MB = 8;
/** SPEC §7.5: values must be JSON-serialisable and at most 256 KB (UTF-8 bytes of the JSON). */
export const SANDBOX_RESULT_MAX_BYTES = 256 * 1024;
/** Largest accepted TypeScript source (D-100). */
export const SANDBOX_SOURCE_MAX_BYTES = 64 * 1024;
/** Largest accepted `POST /execute` body, input included (D-100). */
export const SANDBOX_REQUEST_MAX_BYTES = 4 * 1024 * 1024;
/** Captured console limits (D-100). Further lines are dropped and one notice line is added. */
export const SANDBOX_LOG_MAX_ENTRIES = 200;
export const SANDBOX_LOG_MESSAGE_MAX_CHARS = 2_000;
/** `weir.fetch` limits per execution (D-100). */
export const SANDBOX_FETCH_MAX_CALLS = 20;
export const SANDBOX_FETCH_MAX_CONNECTIONS = 50;
/** Largest callback body the engine accepts (a `weir.fetch` request with its body). */
export const SANDBOX_FETCH_REQUEST_MAX_BYTES = 1024 * 1024;
export const SANDBOX_FETCH_RESPONSE_MAX_BYTES = 1024 * 1024;

const utf8Bytes = (value: string): number => new TextEncoder().encode(value).length;

// --- Engine to sandbox ----------------------------------------------------------------------------

const connectionIdSchema = z.string().min(1).max(100);

/** Lets code call `weir.fetch`; absent when the step may use no connections. */
export const sandboxCapabilitySchema = z.strictObject({
  /** Engine endpoint the sandbox calls back on (reachable on `sandbox_net` only). */
  callbackUrl: z.url({ protocol: /^https?$/ }),
  /** Opaque token minted by the engine for this step attempt. Never logged. */
  token: z.string().min(16).max(4_096),
  /** Connections the token allows. The sandbox refuses others without calling back. */
  connectionIds: z.array(connectionIdSchema).max(SANDBOX_FETCH_MAX_CONNECTIONS),
});
export type SandboxCapability = z.infer<typeof sandboxCapabilitySchema>;

/** The object code receives as its only argument: `export default async ({ event, steps, run }) => …`. */
export const sandboxInputSchema = z.strictObject({
  event: z.unknown(),
  steps: z.record(z.string(), z.unknown()),
  run: z.record(z.string(), z.unknown()),
});
export type SandboxInput = z.infer<typeof sandboxInputSchema>;

/** Body of `POST /execute`. */
export const sandboxExecuteRequestSchema = z.strictObject({
  source: z
    .string()
    .min(1)
    .refine((value) => utf8Bytes(value) <= SANDBOX_SOURCE_MAX_BYTES, {
      message: `Source must be at most ${SANDBOX_SOURCE_MAX_BYTES / 1024} KB`,
    }),
  input: sandboxInputSchema,
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(SANDBOX_TIMEOUT_MAX_MS)
    .default(SANDBOX_TIMEOUT_DEFAULT_MS),
  memoryMb: z
    .number()
    .int()
    .min(SANDBOX_MEMORY_MIN_MB)
    .max(SANDBOX_MEMORY_MAX_MB)
    .default(SANDBOX_MEMORY_MAX_MB),
  capability: sandboxCapabilitySchema.optional(),
});
export type SandboxExecuteRequest = z.output<typeof sandboxExecuteRequestSchema>;
export type SandboxExecuteRequestInput = z.input<typeof sandboxExecuteRequestSchema>;

// --- Sandbox to engine: result --------------------------------------------------------------------

export const SANDBOX_LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type SandboxLogLevel = (typeof SANDBOX_LOG_LEVELS)[number];

/** One captured console line. `atMs` is milliseconds since the execution started. */
export const sandboxLogSchema = z.object({
  level: z.enum(SANDBOX_LOG_LEVELS),
  message: z.string(),
  atMs: z.number().int().nonnegative(),
});
export type SandboxLog = z.infer<typeof sandboxLogSchema>;

/**
 * Why an execution failed (D-100). Only `internal_error` (and a `503 busy` answer) are worth
 * retrying unchanged; the others fail the same way every time.
 */
export const SANDBOX_ERROR_CODES = [
  'compile_error',
  'invalid_source',
  'runtime_error',
  'timeout',
  'memory_limit',
  'invalid_result',
  'result_too_large',
  'internal_error',
] as const;
export type SandboxErrorCode = (typeof SANDBOX_ERROR_CODES)[number];

export const sandboxErrorSchema = z.object({
  code: z.enum(SANDBOX_ERROR_CODES),
  /** Error class name for `runtime_error` (`TypeError`, or the name code gave its error). */
  name: z.string().optional(),
  /** What happened, for the run page. Comes from the code itself for `runtime_error`. */
  message: z.string(),
});
export type SandboxErrorBody = z.infer<typeof sandboxErrorSchema>;

/** Largest request body kept per simulated call (UTF-16 units of its JSON); longer ones are cut. */
export const SANDBOX_SIMULATED_BODY_MAX_CHARS = 4_000;

/** ADR 0009: a `weir.fetch` call a simulated test run did not send. Header names only. */
export const sandboxSimulatedRequestSchema = z.object({
  connectionId: z.string(),
  method: z.string(),
  path: z.string(),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  headers: z.array(z.string()),
  body: z.unknown().optional(),
});
export type SandboxSimulatedRequest = z.infer<typeof sandboxSimulatedRequestSchema>;

const resultBase = {
  logs: z.array(sandboxLogSchema),
  durationMs: z.number().int().nonnegative(),
  simulated: z.array(sandboxSimulatedRequestSchema).optional(),
};

/** `200` body of `POST /execute`: `{ ok, value | error, logs, durationMs }` (SPEC §7.5). */
export const sandboxExecuteResponseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown(), ...resultBase }),
  z.object({ ok: z.literal(false), error: sandboxErrorSchema, ...resultBase }),
]);
export type SandboxExecuteResponse = z.infer<typeof sandboxExecuteResponseSchema>;

// --- Sandbox to engine: capability callback ------------------------------------------------------

export const SANDBOX_FETCH_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

/**
 * The `req` argument of `weir.fetch(connectionId, req)`. `path` is relative to the
 * connection's base URL (absolute URLs are refused), so credentials only ever go to the host the
 * connection was set up for.
 */
export const sandboxFetchRequestSchema = z.strictObject({
  method: z.enum(SANDBOX_FETCH_METHODS).default('GET'),
  path: z
    .string()
    .max(2_048)
    .regex(/^\/(?!\/)/, 'Path must start with a single /, relative to the connection')
    .default('/'),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  headers: z
    .record(z.string().regex(/^[A-Za-z0-9-]{1,100}$/), z.string().max(4_096))
    .refine((headers) => Object.keys(headers).length <= 50, 'At most 50 headers')
    .optional(),
  body: z.unknown().optional(),
});
export type SandboxFetchRequest = z.output<typeof sandboxFetchRequestSchema>;

/** Body the sandbox posts to `capability.callbackUrl` (with `Authorization: Bearer <token>`). */
export const sandboxCallbackRequestSchema = z.strictObject({
  connectionId: connectionIdSchema,
  request: sandboxFetchRequestSchema,
});
export type SandboxCallbackRequest = z.output<typeof sandboxCallbackRequestSchema>;

/**
 * `200` body of the callback: what the connection's service answered, whatever its status. A
 * non-2xx callback status (problem details) means the engine refused the call itself, for example
 * an expired token or a connection outside the step's grant.
 */
export const sandboxFetchResponseSchema = z.object({
  status: z.number().int().min(100).max(599),
  headers: z.record(z.string(), z.string()),
  /** Parsed JSON when the service answered JSON, otherwise the text. */
  body: z.unknown(),
  /** ADR 0009: true when a simulated test run did not send the request; code may check it. */
  simulated: z.literal(true).optional(),
});
export type SandboxFetchResponse = z.infer<typeof sandboxFetchResponseSchema>;
