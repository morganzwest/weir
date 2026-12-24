// RFC 9457 problem details returned by every Weir HTTP service (SPEC §8, CONVENTIONS §5).
import { z } from 'zod';

/** Media type for problem detail responses (RFC 9457 §3). */
export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/** Prefix of every Weir problem `type` URI. The full URI is `urn:weir:problem:<code>`. */
export const PROBLEM_TYPE_PREFIX = 'urn:weir:problem:';

/** `type` URI for a problem code. */
export const problemType = (code: string): string => `${PROBLEM_TYPE_PREFIX}${code}`;

/** One gateway check result as recorded on an event (SPEC §6.1 `checks[]`). `ok: null` = skipped. */
export const gatewayCheckSchema = z.object({
  k: z.string(),
  ok: z.boolean().nullable(),
  d: z.string(),
});
export type GatewayCheck = z.infer<typeof gatewayCheckSchema>;

/** One invalid field in a request or payload. `path` uses dot notation (`data.guest.room`). */
export const fieldIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});
export type FieldIssue = z.infer<typeof fieldIssueSchema>;

/**
 * Problem details body: `{ type, title, status, detail, code, checks? }` (SPEC §8), plus optional
 * `errors` (field issues for validation failures), `traceId` (to quote to support), and for a
 * blocked event its `eventId` and the `duplicateOf` event the Idempotency check found (D-87).
 */
export const problemDetailsSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int().min(400).max(599),
  detail: z.string(),
  code: z.string(),
  checks: z.array(gatewayCheckSchema).optional(),
  errors: z.array(fieldIssueSchema).optional(),
  traceId: z.string().optional(),
  eventId: z.string().optional(),
  duplicateOf: z.string().optional(),
  /** Seconds to wait before trying again, as in the `Retry-After` header (429, D-131). */
  retryAfter: z.number().int().min(1).optional(),
});
export type ProblemDetails = z.infer<typeof problemDetailsSchema>;
