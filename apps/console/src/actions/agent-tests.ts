'use server';

// Tests tab server actions (D-287 to D-290, CONVENTIONS §8). Each re-reads the tenant context from
// the session (D-88), checks its arguments with zod and calls a core service, which authorises
// (every member reads tests; `agents:write` saves, removes, changes the switches and runs them) and
// runs in withTenant(). Domain errors become `{ ok: false, error }` with field errors for the form;
// nothing else about them reaches the browser, and nothing about a test is logged.

import {
  type AgentTestRunDetail,
  type AgentTestRunView,
  type AgentTests,
  deleteAgentTest,
  getAgentTestRun,
  getAgentTests,
  runAgentTests,
  type SavedAgentTest,
  saveAgentTest,
  setAgentTestSettings,
} from '@weir/core';
import {
  type AgentTestSettings,
  isWeirError,
  type RunAgentTestsInput,
  type SaveAgentTestInput,
  type UpdateAgentTestSettingsInput,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';
import type { AgentsActionResult } from './agents';

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'agent-tests-actions',
});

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
      'agent tests action failed',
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

/** The Tests tab: tests, the switches, recent runs and the newest run's results. */
export async function agentTestsAction(
  params: TenantParams,
  agentId: unknown,
): Promise<AgentsActionResult<AgentTests>> {
  return run('tests', params, (ctx) => getAgentTests(ctx, ctx.workspace.id, parsed(id, agentId)));
}

/** An older run with its results. */
export async function agentTestRunAction(
  params: TenantParams,
  agentId: unknown,
  testRunId: unknown,
): Promise<AgentsActionResult<AgentTestRunDetail>> {
  return run('test_run', params, (ctx) =>
    getAgentTestRun(ctx, ctx.workspace.id, parsed(id, agentId), parsed(id, testRunId)),
  );
}

/** "Save test" (`agents:write`). The service validates the input. */
export async function saveAgentTestAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<SavedAgentTest>> {
  return run('test_save', params, (ctx) =>
    saveAgentTest(ctx, ctx.workspace.id, parsed(id, agentId), input as SaveAgentTestInput),
  );
}

/** "Remove test" (`agents:write`). */
export async function deleteAgentTestAction(
  params: TenantParams,
  agentId: unknown,
  caseId: unknown,
): Promise<AgentsActionResult<{ id: string }>> {
  return run('test_delete', params, (ctx) =>
    deleteAgentTest(ctx, ctx.workspace.id, parsed(id, agentId), parsed(id, caseId)),
  );
}

/** The suite's switches (`agents:write`). */
export async function setAgentTestSettingsAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<AgentTestSettings>> {
  return run('test_settings', params, (ctx) =>
    setAgentTestSettings(
      ctx,
      ctx.workspace.id,
      parsed(id, agentId),
      input as UpdateAgentTestSettingsInput,
    ),
  );
}

/** "Run all" or "Run" on one test (`agents:write`). */
export async function runAgentTestsAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<AgentsActionResult<AgentTestRunView>> {
  return run('tests_run', params, (ctx) =>
    runAgentTests(ctx, ctx.workspace.id, parsed(id, agentId), input as RunAgentTestsInput),
  );
}
