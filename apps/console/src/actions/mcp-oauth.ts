'use server';

// The consent screen of the workspace MCP server's OAuth (SPEC FR-111, D-263, D-265): "Allow" and
// "Deny". Each re-reads the session (never trusts the page) and hands the original authorisation
// request back to core, which validates it again, so a tampered form can only change the person's
// own choice. The result is where the browser goes next: the client's redirect URI with a one-time
// code, or with `error=access_denied`. Codes and the request are never logged.

import { parseSignInMethod } from '@weir/auth';
import { authorizeMcpClient, denyMcpAuthorization, type McpConsentPerson } from '@weir/core';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getSession } from '../server/session';

export type McpConsentActionResult =
  | { ok: true; url: string }
  | {
      ok: false;
      code: 'signed_out' | 'invalid' | 'not_found' | 'forbidden' | 'two_factor' | 'failed';
      error: string;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'mcp-oauth-actions',
});

/** The authorisation request as the page received it: string values only. */
const requestSchema = z.record(z.string().max(100), z.string().max(4_000));

const allowSchema = z.strictObject({
  request: requestSchema,
  org: z.string().min(1).max(100),
  workspaceId: z.string().min(1).max(64),
  scopes: z.array(z.string().max(100)).max(10),
});

const denySchema = z.strictObject({ request: requestSchema });

const SIGNED_OUT = 'Your session has ended. Sign in again, then authorise the client.';
const INVALID = 'This request is not valid. Start connecting from the client again.';
const FAILED = 'Something went wrong. Try again in a moment.';

async function consentPerson(): Promise<McpConsentPerson | null> {
  const session = await getSession();
  if (!session) return null;
  return {
    id: session.user.id,
    name: session.user.name,
    factors: {
      totpEnabled:
        (session.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled === true,
      signInMethod: parseSignInMethod((session.session as { authMethod?: unknown }).authMethod),
    },
  };
}

/** "Allow": creates the grant and returns the client's redirect URI with the code (D-265). */
export async function approveMcpClientAction(input: unknown): Promise<McpConsentActionResult> {
  const parsed = allowSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid', error: INVALID };
  const person = await consentPerson();
  if (!person) return { ok: false, code: 'signed_out', error: SIGNED_OUT };
  const { request, org, workspaceId, scopes } = parsed.data;
  try {
    const outcome = await authorizeMcpClient(person, request, { org, workspaceId, scopes });
    if (outcome.kind === 'redirect') return { ok: true, url: outcome.url };
    return { ok: false, code: outcome.code, error: outcome.message };
  } catch (error) {
    logger.error(
      { action: 'approve', err: error instanceof Error ? { name: error.name } : {} },
      'MCP consent action failed',
    );
    return { ok: false, code: 'failed', error: FAILED };
  }
}

/** "Deny": returns the client's redirect URI with `error=access_denied`. */
export async function denyMcpClientAction(input: unknown): Promise<McpConsentActionResult> {
  const parsed = denySchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid', error: INVALID };
  if (!(await getSession())) return { ok: false, code: 'signed_out', error: SIGNED_OUT };
  try {
    const outcome = await denyMcpAuthorization(parsed.data.request);
    if (outcome.kind === 'redirect') return { ok: true, url: outcome.url };
    return { ok: false, code: 'invalid', error: outcome.message };
  } catch (error) {
    logger.error(
      { action: 'deny', err: error instanceof Error ? { name: error.name } : {} },
      'MCP consent action failed',
    );
    return { ok: false, code: 'failed', error: FAILED };
  }
}
