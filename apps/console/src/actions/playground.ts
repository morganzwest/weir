'use server';

// Agent Playground server actions (T3.10, SPEC FR-46, CONVENTIONS §8, D-124). Each re-reads the
// tenant context from the session (D-88) and calls a core service, which authorises
// (`events:send` to send, `events:read` and `runs:read` to read the log) and publishes through
// the gateway as the signed-in person. Domain errors become `{ ok: false, error }`; nothing else
// about them reaches the browser, and guest words are never logged.

import {
  getPlaygroundConversation,
  getPlaygroundReplyDrafts,
  type PlaygroundConversation,
  type PlaygroundReplyDraft,
  type SentPlaygroundMessage,
  sendPlaygroundMessage,
} from '@weir/core';
import { isWeirError } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type PlaygroundActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'playground-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
// A malformed ID reads as unknown (404 or an empty log), not as a failure.
const idSchema = z.string().max(100).catch('');

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<PlaygroundActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'validation_failed') {
        return { ok: false, code: 'invalid', error: error.detail };
      }
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'playground action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

/** Sends a guest message to the agent's workspace on the real bus (FR-46, D-124). */
export async function sendPlaygroundMessageAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<PlaygroundActionResult<SentPlaygroundMessage>> {
  return run('send', params, (ctx) => sendPlaygroundMessage(ctx, idSchema.parse(agentId), input));
}

/** The log of a Playground conversation. */
export async function playgroundConversationAction(
  params: TenantParams,
  conversationId: unknown,
): Promise<PlaygroundActionResult<PlaygroundConversation>> {
  return run('conversation', params, (ctx) =>
    getPlaygroundConversation(ctx, idSchema.parse(conversationId)),
  );
}

/**
 * The replies agents are writing into a Playground conversation right now (D-272, D-273). Read
 * when the `replies` topic touches a turn, so it stays small: turn ID, agent name, text so far.
 */
export async function playgroundReplyDraftsAction(
  params: TenantParams,
  conversationId: unknown,
): Promise<PlaygroundActionResult<{ drafts: PlaygroundReplyDraft[] }>> {
  return run('reply_drafts', params, (ctx) =>
    getPlaygroundReplyDrafts(ctx, idSchema.parse(conversationId)),
  );
}
