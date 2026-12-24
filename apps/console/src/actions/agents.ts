'use server';

// Agents and Agent page server actions (T3.5, SPEC FR-40, FR-42, FR-47, CONVENTIONS §8, D-120).
// Each re-reads the tenant context from the session (D-88), validates its input with zod and
// calls a core service, which authorises (`agents:write` or `runs:read`, SPEC §2.1) and runs in
// withTenant(). Domain errors become `{ ok: false, error }` with field errors for forms; nothing
// else about them reaches the browser.

import {
  type AgentActivity,
  type AgentFormOptions,
  type AgentHistory,
  type AgentListRow,
  type AgentPage,
  type AgentRestorePreview,
  type AgentVersionComparison,
  activateAgent,
  activateJev,
  compareAgentVersions,
  createAgent,
  createJev,
  type DeletedAgent,
  type DuplicateAgentOptions,
  type DuplicatedAgent,
  deleteAgent,
  discardAgentDraft,
  duplicateAgent,
  getAgentActivity,
  getAgentConversations,
  getAgentFormOptions,
  getAgentHistory,
  getAgentPage,
  getDuplicateOptions,
  getJevFormOptions,
  getJevPage,
  hubspotInboxOptions,
  hubspotOAuthClientFromEnv,
  type JevFormOptions,
  type JevListRow,
  type JevPage,
  listAgentRows,
  listJevRows,
  pauseAgent,
  pauseJev,
  previewAgentRestore,
  publishAgentDraft,
  type RestoredAgentVersion,
  restoreAgentVersion,
  saveAgentDraft,
  setAgentAccess,
  setAgentConversations,
  setJevAccess,
  updateAgent,
  updateJev,
} from '@weir/core';
import {
  type AgentConversations,
  type AgentDetail,
  type AgentInboxOption,
  isWeirError,
  type JevDetail,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { providerKeyDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type AgentsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Issue paths (`name`, `model`, `confirmHighRisk`) to messages, for the forms. */
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'agents-actions' });

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const id = z.string().min(1).max(100);

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<AgentsActionResult<T>> {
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
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'agents action failed',
    );
    return { ok: false, code: 'failed', error: SOMETHING_WENT_WRONG };
  }
}

function parsed<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new ValidationFailed(
      'The request is not valid.',
      result.error.issues.map((issue) => ({
        path: issue.path.map(String).join('.'),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

/** The Agents list with today's usage. */
export async function agentRowsAction(
  params: TenantParams,
): Promise<AgentsActionResult<AgentListRow[]>> {
  return run('rows', params, (ctx) => listAgentRows(ctx, ctx.workspace.id));
}

/** Everything on the Agent page except activity. */
export async function agentPageAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentPage>> {
  return run('page', params, (ctx) => getAgentPage(ctx, ctx.workspace.id, parsed(id, agentId)));
}

/** The Activity tab (`runs:read`). */
export async function agentActivityAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentActivity>> {
  return run('activity', params, (ctx) =>
    getAgentActivity(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}

/** New agent (`agents:write`). The service validates the input. */
export async function createAgentAction(
  params: TenantParams,
  input: unknown,
): Promise<AgentsActionResult<AgentDetail>> {
  return run('create', params, (ctx) =>
    createAgent(ctx, ctx.workspace.id, input as Parameters<typeof createAgent>[2]),
  );
}

/** Configuration tab (`agents:write`). */
export async function updateAgentAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<AgentDetail>> {
  return run('update', params, (ctx) =>
    updateAgent(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof updateAgent>[3],
    ),
  );
}

/** D-322: "Save as draft" / "Save draft" on the Configuration tab (`agents:write`). */
export async function saveAgentDraftAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<Awaited<ReturnType<typeof saveAgentDraft>>>> {
  return run('draft_save', params, (ctx) =>
    saveAgentDraft(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof saveAgentDraft>[3],
    ),
  );
}

/** D-322: "Publish draft": the draft becomes the next live version (`agents:write`). */
export async function publishAgentDraftAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<Awaited<ReturnType<typeof publishAgentDraft>>>> {
  return run('draft_publish', params, (ctx) =>
    publishAgentDraft(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof publishAgentDraft>[3],
    ),
  );
}

/** D-322: "Discard draft" (`agents:write`). */
export async function discardAgentDraftAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<null>> {
  return run('draft_discard', params, async (ctx) => {
    await discardAgentDraft(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof discardAgentDraft>[3],
    );
    return null;
  });
}

/** Access and knowledge tab (`agents:write`). */
export async function setAgentAccessAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<AgentDetail>> {
  return run('access', params, (ctx) =>
    setAgentAccess(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof setAgentAccess>[3],
    ),
  );
}

/** D-355: the agent's conversation settings and the agents it takes turns with (any member). */
export async function getAgentConversationsAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentConversations>> {
  return run('conversations', params, (ctx) =>
    getAgentConversations(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}

/** D-355: inboxes, taking turns and priority (`agents:write`). Not a new agent version. */
export async function setAgentConversationsAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<AgentConversations>> {
  return run('conversations', params, (ctx) =>
    setAgentConversations(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof setAgentConversations>[3],
    ),
  );
}

/** D-355: the HubSpot inboxes an agent can be limited to, read live for their names. */
export async function agentInboxOptionsAction(
  params: TenantParams,
): Promise<AgentsActionResult<{ options: AgentInboxOption[]; unavailable: boolean }>> {
  return run('inbox options', params, (ctx) =>
    hubspotInboxOptions({ tenant: ctx.tenant, role: ctx.role }, ctx.workspace.id, {
      vault: providerKeyDeps().vault,
      oauth: hubspotOAuthClientFromEnv(),
    }),
  );
}

/** Pause (`agents:write`). */
export async function pauseAgentAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentDetail>> {
  return run('pause', params, (ctx) => pauseAgent(ctx, ctx.workspace.id, parsed(id, agentId)));
}

/** Activate (`agents:write`). */
export async function activateAgentAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentDetail>> {
  return run('activate', params, (ctx) =>
    activateAgent(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}

/** Delete with the typed name (`agents:write`, D-12). */
export async function deleteAgentAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<DeletedAgent>> {
  return run('delete', params, (ctx) =>
    deleteAgent(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof deleteAgent>[3],
    ),
  );
}

/** The New agent dialog's model select and contracts. */
export async function agentFormOptionsAction(
  params: TenantParams,
): Promise<AgentsActionResult<AgentFormOptions>> {
  return run('form_options', params, (ctx) => getAgentFormOptions(ctx, ctx.workspace.id));
}

// Jev (D-256): the rules-based agent type. Delete and Activity use the actions above.

/** The Jev section of the Agents page. */
export async function jevRowsAction(
  params: TenantParams,
): Promise<AgentsActionResult<JevListRow[]>> {
  return run('jev_rows', params, (ctx) => listJevRows(ctx, ctx.workspace.id));
}

/** What the New Jev dialog offers. */
export async function jevFormOptionsAction(
  params: TenantParams,
): Promise<AgentsActionResult<JevFormOptions>> {
  return run('jev_form_options', params, (ctx) => getJevFormOptions(ctx, ctx.workspace.id));
}

/** Everything on the Jev page except activity. */
export async function jevPageAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<JevPage>> {
  return run('jev_page', params, (ctx) => getJevPage(ctx, ctx.workspace.id, parsed(id, agentId)));
}

/** New Jev (`agents:write`). The service validates the input. */
export async function createJevAction(
  params: TenantParams,
  input: unknown,
): Promise<AgentsActionResult<JevDetail>> {
  return run('jev_create', params, (ctx) =>
    createJev(ctx, ctx.workspace.id, input as Parameters<typeof createJev>[2]),
  );
}

/** Rules tab (`agents:write`). */
export async function updateJevAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<JevDetail>> {
  return run('jev_update', params, (ctx) =>
    updateJev(ctx, ctx.workspace.id, parsed(id, agentId), input as Parameters<typeof updateJev>[3]),
  );
}

/** Access and Subscriptions tabs (`agents:write`). */
export async function setJevAccessAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<JevDetail>> {
  return run('jev_access', params, (ctx) =>
    setJevAccess(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof setJevAccess>[3],
    ),
  );
}

/** Pause or activate a Jev (`agents:write`). */
export async function setJevStatusAction(
  params: TenantParams,
  agentId: unknown,
  status: unknown,
): Promise<AgentsActionResult<JevDetail>> {
  return run('jev_status', params, (ctx) =>
    parsed(z.enum(['active', 'paused']), status) === 'paused'
      ? pauseJev(ctx, ctx.workspace.id, parsed(id, agentId))
      : activateJev(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}

// Versions (D-261) and duplicate (D-262), for agents and Jevs alike.

const version = z.number().int().min(1).max(1_000_000);

/** The History tab: versions newest first (every member). */
export async function agentHistoryAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentHistory>> {
  return run('history', params, (ctx) =>
    getAgentHistory(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}

/** What changed between two versions (every member). */
export async function compareAgentVersionsAction(
  params: TenantParams,
  agentId: unknown,
  from: unknown,
  to: unknown,
): Promise<AgentsActionResult<AgentVersionComparison>> {
  return run('compare_versions', params, (ctx) =>
    compareAgentVersions(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      parsed(version, from),
      parsed(version, to),
    ),
  );
}

/** What restoring a version would change, for its confirmation (`agents:write`). */
export async function previewAgentRestoreAction(
  params: TenantParams,
  agentId: unknown,
  restoreVersion: unknown,
): Promise<AgentsActionResult<AgentRestorePreview>> {
  return run('restore_preview', params, (ctx) =>
    previewAgentRestore(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      parsed(version, restoreVersion),
    ),
  );
}

/** Restore a version as a new one (`agents:write`). The service validates the input. */
export async function restoreAgentVersionAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<RestoredAgentVersion>> {
  return run('restore_version', params, (ctx) =>
    restoreAgentVersion(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof restoreAgentVersion>[3],
    ),
  );
}

/** What the Duplicate dialog offers (every member reads; duplicating needs `agents:write`). */
export async function duplicateOptionsAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<DuplicateAgentOptions>> {
  return run('duplicate_options', params, (ctx) =>
    getDuplicateOptions(ctx, ctx.workspace.id, parsed(id, agentId)),
  );
}

/** Duplicate an agent or a Jev, paused (`agents:write`). The service validates the input. */
export async function duplicateAgentAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<DuplicatedAgent>> {
  return run('duplicate', params, (ctx) =>
    duplicateAgent(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as Parameters<typeof duplicateAgent>[3],
    ),
  );
}
