// Capability tokens for `weir.fetch` (SPEC §7.5, SEC-05, D-100, D-108). The engine mints one
// token per code step attempt, bound to the run, node and attempt (`runId:nodeId:attempt`), the
// tenant and the connections the step may call, with a short expiry. The sandbox passes it back
// unchanged on capability callbacks; any engine replica verifies it with the shared key.
//
// Format: `cap1.<base64url(JSON claims)>.<base64url(HMAC-SHA256)>`. The key is
// `ENGINE_CAPABILITY_SECRET`, which only engine processes hold: the sandbox never sees it, so code
// that escaped its isolate still cannot mint or widen a token. Claims hold IDs only (no personal
// data); the token is still treated as a credential and never logged.

import { createHmac, timingSafeEqual } from 'node:crypto';
import { SANDBOX_FETCH_MAX_CONNECTIONS } from '@weir/schemas';
import { z } from 'zod';

const PREFIX = 'cap1';
/** Domain separation: the same secret must never produce a valid MAC for anything else. */
const MAC_CONTEXT = 'weir.capability.v1';

/** Shortest accepted `ENGINE_CAPABILITY_SECRET`. */
export const CAPABILITY_SECRET_MIN_LENGTH = 32;
/** Longest lifetime a verifier accepts, whatever the token says (largest step limit plus slack). */
export const CAPABILITY_MAX_TTL_MS = 60_000;

const claimsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
  run: z.string().min(1).max(100),
  node: z.string().min(1).max(64),
  att: z.number().int().min(1),
  key: z.string().min(1).max(200),
  con: z.array(z.string().min(1).max(100)).max(SANDBOX_FETCH_MAX_CONNECTIONS),
  /** Present when a simulated test run must not send changes (ADR 0009). */
  sim: z.literal(true).optional(),
  /** Expiry, milliseconds since the epoch (from the injected clock). */
  exp: z.number().int().positive(),
});

/** What a capability token grants. */
export interface CapabilityClaims {
  orgId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  /** The step's side-effect key, shared by its automatic retries (ADR 0007). */
  idempotencyKey: string;
  connectionIds: readonly string[];
  /** The step belongs to a simulated test run: calls that change something are not sent. */
  simulate: boolean;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

/** Why a token was refused; callers answer every reason the same way (no oracle). */
type CapabilityRefusal = 'malformed' | 'signature' | 'expired';

type CapabilityCheck =
  { ok: true; claims: CapabilityClaims } | { ok: false; reason: CapabilityRefusal };

export interface CapabilityKeys {
  mint(claims: CapabilityClaims): string;
  verify(token: string, nowMs: number): CapabilityCheck;
}

const b64 = (value: Buffer | string): string => Buffer.from(value).toString('base64url');

/** Creates the mint and verify pair for one secret (`ENGINE_CAPABILITY_SECRET`). */
export function createCapabilityKeys(secret: string): CapabilityKeys {
  if (secret.length < CAPABILITY_SECRET_MIN_LENGTH) {
    throw new Error(
      `The capability secret must be at least ${CAPABILITY_SECRET_MIN_LENGTH} characters.`,
    );
  }
  const mac = (body: string): Buffer =>
    createHmac('sha256', secret).update(`${MAC_CONTEXT}\n${body}`, 'utf8').digest();

  return {
    mint(claims) {
      const payload = b64(
        JSON.stringify({
          org: claims.orgId,
          ws: claims.workspaceId,
          run: claims.runId,
          node: claims.nodeId,
          att: claims.attempt,
          key: claims.idempotencyKey,
          con: [...claims.connectionIds],
          ...(claims.simulate ? { sim: true } : {}),
          exp: claims.expiresAt,
        }),
      );
      const body = `${PREFIX}.${payload}`;
      return `${body}.${b64(mac(body))}`;
    },
    verify(token, nowMs) {
      const parts = token.split('.');
      if (parts.length !== 3 || parts[0] !== PREFIX || !parts[1] || !parts[2]) {
        return { ok: false, reason: 'malformed' };
      }
      const body = `${parts[0]}.${parts[1]}`;
      const expected = mac(body);
      const presented = Buffer.from(parts[2], 'base64url');
      if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
        return { ok: false, reason: 'signature' };
      }
      let raw: unknown;
      try {
        raw = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      } catch {
        return { ok: false, reason: 'malformed' };
      }
      const parsed = claimsSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, reason: 'malformed' };
      const c = parsed.data;
      if (c.exp <= nowMs || c.exp - nowMs > CAPABILITY_MAX_TTL_MS) {
        return { ok: false, reason: 'expired' };
      }
      return {
        ok: true,
        claims: {
          orgId: c.org,
          workspaceId: c.ws,
          runId: c.run,
          nodeId: c.node,
          attempt: c.att,
          idempotencyKey: c.key,
          connectionIds: c.con,
          simulate: c.sim === true,
          expiresAt: c.exp,
        },
      };
    },
  };
}
