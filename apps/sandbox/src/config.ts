import { SANDBOX_SECRET_MIN_LENGTH } from '@weir/schemas';
import { z } from 'zod';

const configSchema = z.object({
  SANDBOX_HOST: z.string().min(1).default('127.0.0.1'),
  // SPEC §7.2: the engine calls sandbox:8080.
  SANDBOX_PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  // SPEC §7.5: shared secret the engine presents as `Authorization: Bearer <secret>`.
  SANDBOX_SECRET: z
    .string({ error: 'SANDBOX_SECRET is required' })
    .min(
      SANDBOX_SECRET_MIN_LENGTH,
      `SANDBOX_SECRET must be at least ${SANDBOX_SECRET_MIN_LENGTH} characters`,
    ),
  // D-100: executions at once per container; each isolate may use up to ~3x its 128 MB limit.
  SANDBOX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
});

export type SandboxConfig = {
  host: string;
  port: number;
  secret: string;
  concurrency: number;
};

/** Reads and validates the sandbox settings from the environment (documented in .env.example). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): SandboxConfig {
  const parsed = configSchema.parse(env);
  return {
    host: parsed.SANDBOX_HOST,
    port: parsed.SANDBOX_PORT,
    secret: parsed.SANDBOX_SECRET,
    concurrency: parsed.SANDBOX_CONCURRENCY,
  };
}
