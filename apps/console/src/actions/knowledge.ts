'use server';

// Knowledge page server actions (T3.6, SPEC FR-50, FR-51, FR-54, D-121). Each re-reads the tenant
// context from the session (D-88), validates its input and calls a core service, which authorises
// (`knowledge:write` or `providers:manage`, SPEC §2.1), checks uploads and runs in withTenant().
// Files arrive as multipart form data (the body limit is set in next.config.ts); their bytes are
// never logged. Domain errors become `{ ok: false, error }` with field errors for the dialog.
// SharePoint sources (D-250): the client secret goes straight to the vault through core and is
// never logged or returned; Microsoft's own error text never reaches the page.

import {
  addKnowledgeSource,
  connectSharepointSource,
  inspectSharepointSite,
  knowledgeEmbeddingView,
  type LiveConnectionTest,
  listKnowledgeSources,
  reindexKnowledgeSource,
  removeKnowledgeSource,
  setEmbeddingModel,
  syncKnowledgeSourceNow,
  testLiveKnowledgeSource,
} from '@weir/core';
import {
  type EmbeddingSetting,
  isWeirError,
  KNOWLEDGE_COPY,
  KNOWLEDGE_LIMITS,
  type KnowledgeEmbeddingView,
  type KnowledgeSourceRow,
  type SharepointSiteInspection,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { providerKeyDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type KnowledgeActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /**
       * Issue paths (`name`, `files`, `confirmation`; SharePoint `tenantId`, `clientId`,
       * `clientSecret`, `siteUrl`, `targets`, `targets.<n>.folder`) to messages, for the dialogs.
       */
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'knowledge-actions',
});

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const sourceId = z.string().min(1).max(100);
const confirmation = z.string().max(200);

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<KnowledgeActionResult<T>> {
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
      if (error.code === 'conflict') {
        return {
          ok: false,
          code: 'conflict',
          error: error.detail,
          ...(error.detail === KNOWLEDGE_COPY.nameTaken
            ? { fieldErrors: { name: error.detail } }
            : {}),
        };
      }
    }
    // Never the error's message: it may quote a third party's answer.
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'knowledge action failed',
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

/** The sources table. */
export async function knowledgeRowsAction(
  params: TenantParams,
): Promise<KnowledgeActionResult<KnowledgeSourceRow[]>> {
  return run('rows', params, (ctx) => listKnowledgeSources(ctx, ctx.workspace.id));
}

/** The embedding model card. */
export async function knowledgeEmbeddingAction(
  params: TenantParams,
): Promise<KnowledgeActionResult<KnowledgeEmbeddingView>> {
  return run('embedding', params, (ctx) => knowledgeEmbeddingView(ctx, ctx.workspace.id));
}

/** Add source (`knowledge:write`): form data with `name` and one or more `files`. */
export async function addKnowledgeSourceAction(
  params: TenantParams,
  form: FormData,
): Promise<KnowledgeActionResult<{ id: string }>> {
  return run('add', params, async (ctx) => {
    if (!(form instanceof FormData)) throw new ValidationFailed('The request is not valid.', []);
    const name = form.get('name');
    const entries = form.getAll('files');
    if (entries.length > KNOWLEDGE_LIMITS.maxFiles) {
      throw new ValidationFailed('The source could not be added.', [
        { path: 'files', message: KNOWLEDGE_COPY.tooManyFiles },
      ]);
    }
    const files = [];
    for (const entry of entries) {
      if (typeof entry === 'string') continue;
      files.push({ name: entry.name, bytes: new Uint8Array(await entry.arrayBuffer()) });
    }
    return addKnowledgeSource(ctx, ctx.workspace.id, {
      name: typeof name === 'string' ? name : '',
      files,
    });
  });
}

/** Re-index now (`knowledge:write`). */
export async function reindexKnowledgeSourceAction(
  params: TenantParams,
  id: unknown,
): Promise<KnowledgeActionResult<{ id: string }>> {
  return run('reindex', params, (ctx) =>
    reindexKnowledgeSource(ctx, ctx.workspace.id, parsed(sourceId, id)),
  );
}

/** Remove (`knowledge:write`), with the source name typed to confirm. */
export async function removeKnowledgeSourceAction(
  params: TenantParams,
  id: unknown,
  typed: unknown,
): Promise<KnowledgeActionResult<{ id: string; agents: string[] }>> {
  return run('remove', params, (ctx) =>
    removeKnowledgeSource(ctx, ctx.workspace.id, parsed(sourceId, id), parsed(confirmation, typed)),
  );
}

/** "Test connection" on a live source (`knowledge:write`, D-190). */
export async function testLiveKnowledgeSourceAction(
  params: TenantParams,
  id: unknown,
): Promise<KnowledgeActionResult<LiveConnectionTest>> {
  return run('test-connection', params, (ctx) =>
    testLiveKnowledgeSource(ctx, ctx.workspace.id, parsed(sourceId, id)),
  );
}

/** The organisation's embedding model (`providers:manage`); the service validates the input. */
export async function setEmbeddingModelAction(
  params: TenantParams,
  input: unknown,
): Promise<KnowledgeActionResult<EmbeddingSetting | null>> {
  return run('embedding-model', params, (ctx) => setEmbeddingModel(ctx, ctx.workspace.id, input));
}

/** SharePoint step 1 (`knowledge:write`, D-250): checks the Entra app and lists the libraries. */
export async function inspectSharepointSiteAction(
  params: TenantParams,
  input: unknown,
): Promise<KnowledgeActionResult<SharepointSiteInspection>> {
  return run('sharepoint-inspect', params, (ctx) =>
    inspectSharepointSite(ctx, ctx.workspace.id, input as never, {
      vault: providerKeyDeps().vault,
    }),
  );
}

/** SharePoint step 2 (`knowledge:write`, D-250): connects the site and queues the first sync. */
export async function connectSharepointSourceAction(
  params: TenantParams,
  input: unknown,
): Promise<KnowledgeActionResult<{ id: string }>> {
  return run('sharepoint-connect', params, (ctx) =>
    connectSharepointSource(ctx, ctx.workspace.id, input as never, {
      vault: providerKeyDeps().vault,
    }),
  );
}

/** "Sync now" on a SharePoint source (`knowledge:write`, D-250). */
export async function syncKnowledgeSourceNowAction(
  params: TenantParams,
  id: unknown,
): Promise<KnowledgeActionResult<{ id: string; queued: boolean }>> {
  return run('sync-now', params, (ctx) =>
    syncKnowledgeSourceNow(ctx, ctx.workspace.id, parsed(sourceId, id)),
  );
}
