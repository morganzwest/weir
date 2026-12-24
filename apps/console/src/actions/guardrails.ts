'use server';

// Guardrails page server actions (T6.1, SPEC FR-100..104, CONVENTIONS §8, D-144). Each re-reads the
// tenant context from the session (D-88) and calls a core service, which validates, authorises
// (`policies:write`, `agents:write`, `events:read`) and runs in withTenant(). Domain errors become
// `{ ok: false, error }`; nothing else about them reaches the browser.

import {
  type AgentListRow,
  type Interventions,
  type LoopSimulation,
  listAgentRows,
  listInterventions,
  type PolicySnapshot,
  setAgentBudget,
  simulateRunawayLoop,
  updatePolicies,
} from '@weir/core';
import { isWeirError, NotFound, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type GuardrailsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'guardrails-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<GuardrailsActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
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
      'guardrails action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

/** "Save policies" (FR-100, FR-101). */
export async function savePoliciesAction(
  params: TenantParams,
  input: unknown,
): Promise<GuardrailsActionResult<{ changed: string[]; policy: PolicySnapshot }>> {
  return run('save', params, (ctx) => updatePolicies(ctx, input));
}

const agentIdSchema = z.string().min(1).max(100);

/** The budget dialog (FR-102). A malformed agent ID is "not found", like an unknown one. */
export async function saveAgentBudgetAction(
  params: TenantParams,
  agentId: unknown,
  input: unknown,
): Promise<GuardrailsActionResult<{ id: string; name: string; changed: boolean }>> {
  return run('budget', params, async (ctx) => {
    const id = agentIdSchema.safeParse(agentId);
    if (!id.success) throw new NotFound('Agent not found.');
    const { id: savedId, name, changed } = await setAgentBudget(ctx, id.data, input);
    return { id: savedId, name, changed };
  });
}

/** The live right column: agent budgets and recent interventions (FR-102, FR-103). */
export async function guardrailsSideAction(
  params: TenantParams,
): Promise<GuardrailsActionResult<{ budgets: AgentListRow[]; interventions: Interventions }>> {
  return run('side', params, async (ctx) => {
    const [budgets, interventions] = await Promise.all([
      listAgentRows(ctx, ctx.workspace.id),
      listInterventions(ctx),
    ]);
    return { budgets, interventions };
  });
}

/** "Simulate a runaway loop" (FR-104, admin only). */
export async function simulateLoopAction(
  params: TenantParams,
): Promise<GuardrailsActionResult<LoopSimulation>> {
  return run('simulate', params, (ctx) => simulateRunawayLoop(ctx));
}
