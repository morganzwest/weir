'use server';

// Setup guide server actions (R4, D-210): the person's own guide choices, the live progress the
// guide re-reads after each step, and the sample kit. Each re-reads the tenant context from the
// session (D-88) and calls a core service, which authorises and runs in withTenant(). Errors become
// `{ ok: false, error }`; nothing else about them reaches the browser.

import {
  getFlow,
  getSetupProgress,
  loadSampleKit,
  publishFlow,
  type SampleKitResult,
  SETUP_STEP_KEYS,
  type SetupProgress,
  updateSetupGuide,
} from '@weir/core';
import { Forbidden, NotFound, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { sampleKitDeps } from '../server/sample-kit';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type SetupActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'setup-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

const changeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('welcome_seen') }),
  z.strictObject({ kind: z.literal('hide_guide') }),
  z.strictObject({ kind: z.literal('show_guide') }),
  z.strictObject({ kind: z.literal('skip'), step: z.enum(SETUP_STEP_KEYS) }),
  z.strictObject({ kind: z.literal('unskip'), step: z.enum(SETUP_STEP_KEYS) }),
]);
export type SetupChangeInput = z.infer<typeof changeSchema>;

const PUBLISH_PROBLEM =
  'This flow has problems to fix before it can go live. Open it in the builder to see them.';

/** A problem the person can fix, shown as it is. */
class SetupStepProblem extends Error {}

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<SetupActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof SetupStepProblem) return { ok: false, error: error.message };
    if (error instanceof NotFound) return { ok: false, error: error.detail };
    if (error instanceof Forbidden) {
      return { ok: false, error: 'Your role cannot do this. Ask an Owner or Admin.' };
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'setup action failed',
    );
    return { ok: false, error: 'Something went wrong. Try again in a moment.' };
  }
}

export async function setupProgressAction(
  params: TenantParams,
): Promise<SetupActionResult<SetupProgress>> {
  return run('progress', params, (ctx) => getSetupProgress(ctx));
}

export async function setupChangeAction(
  params: TenantParams,
  change: SetupChangeInput,
): Promise<SetupActionResult<SetupProgress>> {
  // The tenant is resolved first (in `run`), so a page of another tenant is a 404 whatever the
  // input (the console isolation suite, T8.2).
  return run('change', params, async (ctx) => {
    const parsed = changeSchema.safeParse(change);
    if (!parsed.success)
      throw new SetupStepProblem('That change is not recognised. Reload the page.');
    await updateSetupGuide(ctx, parsed.data);
    return getSetupProgress(ctx);
  });
}

export async function loadSampleKitAction(
  params: TenantParams,
): Promise<SetupActionResult<{ kit: SampleKitResult; progress: SetupProgress }>> {
  return run('sample_kit', params, async (ctx) => {
    const kit = await loadSampleKit(ctx, sampleKitDeps());
    await updateSetupGuide(ctx, { kind: 'welcome_seen' });
    return { kit, progress: await getSetupProgress(ctx) };
  });
}

/**
 * Step 6's "Publish flow": publishes the flow's current draft through the flow service, the same
 * call the builder's Publish makes, with the draft revision read just before.
 */
export async function publishSetupFlowAction(
  params: TenantParams,
  flowId: unknown,
): Promise<SetupActionResult<SetupProgress>> {
  return run('publish_flow', params, async (ctx) => {
    const id = z.string().min(1).max(64).safeParse(flowId);
    if (!id.success) throw new SetupStepProblem('Flow not found.');
    const flow = await getFlow(ctx, ctx.workspace.id, id.data);
    try {
      await publishFlow(ctx, ctx.workspace.id, id.data, {
        expectedRevision: flow.draftRevision,
        note: 'Published from the setup guide',
      });
    } catch (error) {
      if (error instanceof ValidationFailed) throw new SetupStepProblem(PUBLISH_PROBLEM);
      throw error;
    }
    return getSetupProgress(ctx);
  });
}
