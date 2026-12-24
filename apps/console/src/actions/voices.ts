'use server';

// Agents > Voices and "How this sounds" server actions (D-230, D-232, SPEC FR-40, FR-42,
// CONVENTIONS §8). Each re-reads the tenant context from the session (D-88), validates its IDs
// with zod and calls a core service, which validates the input, authorises (`agents:write`, or
// any member to read, SPEC §2.1) and runs in withTenant(). Domain errors become
// `{ ok: false, error }` with field errors for forms; a provider failure keeps its D-213 copy.

import {
  createVoice,
  type DeletedVoice,
  deleteVoice,
  getVoicesPage,
  previewReplyStyle,
  updateVoice,
} from '@weir/core';
import {
  isWeirError,
  type ReplyPreview,
  ValidationFailed,
  type VoicesPage,
  type VoiceView,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { replyPreviewDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type VoicesActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'provider' | 'failed';
      error: string;
      /** Issue paths (`name`, `style.signOff`, `confirmName`) to messages, for the forms. */
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'voices-actions' });

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
// A malformed ID reads as unknown (not found), not as a failure.
const id = z.string().max(100).catch('');

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<VoicesActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  // Redirects to sign-in or answers 404 like the page itself (D-88).
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fieldErrors: Record<string, string> = {};
      for (const issue of error.issues) {
        if (issue.path && !(issue.path in fieldErrors)) fieldErrors[issue.path] = issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fieldErrors };
    }
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      // D-213: what the provider said, in words, with where to fix it.
      if (error.code === 'provider_error') {
        return { ok: false, code: 'provider', error: error.detail };
      }
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'voices action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

/** Agents > Voices: every voice with the agents on it. Every member may read it. */
export async function voicesPageAction(
  params: TenantParams,
): Promise<VoicesActionResult<VoicesPage>> {
  return run('page', params, (ctx) => getVoicesPage(ctx, ctx.workspace.id));
}

/** New voice (`agents:write`). The service validates the input. */
export async function createVoiceAction(
  params: TenantParams,
  input: unknown,
): Promise<VoicesActionResult<VoiceView>> {
  return run('create', params, (ctx) =>
    createVoice(ctx, ctx.workspace.id, input as Parameters<typeof createVoice>[2]),
  );
}

/** Saves the voice editor (`agents:write`); its agents reply with it from their next turn. */
export async function updateVoiceAction(
  params: TenantParams,
  voiceId: unknown,
  input: unknown,
): Promise<VoicesActionResult<VoiceView>> {
  return run('update', params, (ctx) =>
    updateVoice(
      ctx,
      ctx.workspace.id,
      id.parse(voiceId),
      input as Parameters<typeof updateVoice>[3],
    ),
  );
}

/** Deletes a voice with its typed name; its agents keep a copy (`agents:write`). */
export async function deleteVoiceAction(
  params: TenantParams,
  voiceId: unknown,
  input: unknown,
): Promise<VoicesActionResult<DeletedVoice>> {
  return run('delete', params, (ctx) =>
    deleteVoice(
      ctx,
      ctx.workspace.id,
      id.parse(voiceId),
      input as Parameters<typeof deleteVoice>[3],
    ),
  );
}

/**
 * "How this sounds" (`agents:write`, D-232): a sample reply with the agent's model and the
 * unsaved style. Its usage counts against the agent's daily budget; nothing else is stored.
 */
export async function previewReplyAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<VoicesActionResult<ReplyPreview>> {
  return run('preview', params, (ctx) =>
    previewReplyStyle(
      ctx,
      ctx.workspace.id,
      id.parse(agentId),
      input as Parameters<typeof previewReplyStyle>[3],
      replyPreviewDeps(),
    ),
  );
}
