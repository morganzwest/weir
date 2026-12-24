'use server';

// Signing out a Weir CLI session from the console (D-345): a person's own sessions in Profile and
// security, and owners and admins any session in Developers > MCP server. The grant and its tokens
// are revoked and `cli_session.revoked` is written; the CLI gets 401 on its next command.

import { revokeCliSession } from '@weir/core';
import { CLI_OAUTH_COPY, isWeirError } from '@weir/schemas';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { getSession } from '../server/session';

const inputSchema = z.strictObject({ grantId: z.string().min(1).max(64) });

export type RevokeCliSessionResult = { ok: true; message: string } | { ok: false; error: string };

export async function revokeCliSessionAction(input: unknown): Promise<RevokeCliSessionResult> {
  const session = await getSession();
  if (!session) return { ok: false, error: 'Your session has ended. Sign in again.' };
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: CLI_OAUTH_COPY.notFound };
  try {
    await revokeCliSession({ id: session.user.id, name: session.user.name }, parsed.data.grantId);
  } catch (error) {
    if (isWeirError(error)) return { ok: false, error: error.message };
    throw error;
  }
  revalidatePath('/account');
  revalidatePath('/[org]/[ws]/developers/[tab]', 'page');
  return { ok: true, message: 'Signed out' };
}
