'use server';

// Contracts and Contract page server actions (T3.2, SPEC FR-30..33, CONVENTIONS §8, D-115,
// D-119). Each re-reads the tenant context from the session (D-88), validates its input with zod
// and calls a core service, which authorises (`contracts:publish`, `contracts:write`,
// `api_keys:manage` or `events:read`, SPEC §2.1) and runs in withTenant(). Domain errors become
// `{ ok: false, error }` with field errors for forms; nothing else about them reaches the browser.

import {
  type ApiKeyContractAccess,
  type ContractCall,
  type ContractListRow,
  type ContractPage,
  createContract,
  deprecateContract,
  getContractPage,
  grantContractToAgent,
  grantContractToApiKey,
  listContractCalls,
  listContractRows,
  publishContractVersion,
  reactivateContract,
  revokeContractFromAgent,
  revokeContractFromApiKey,
} from '@weir/core';
import { type ContractDetail, isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type ContractsActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Issue paths (`name`, `fields.0.name`) to messages, for the dialogs. */
      fieldErrors?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'contracts-actions',
});

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});
const id = z.string().min(1).max(100);
const grantInput = z.strictObject({
  contractId: id,
  granteeId: id,
  confirmHighRisk: z.boolean().optional(),
});
const revokeInput = z.strictObject({ contractId: id, granteeId: id });

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<ContractsActionResult<T>> {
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
      'contracts action failed',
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

/** The Contracts table, with 24-hour counts. */
export async function contractRowsAction(
  params: TenantParams,
): Promise<ContractsActionResult<ContractListRow[]>> {
  return run('rows', params, (ctx) => listContractRows(ctx, ctx.workspace.id));
}

/** Everything on the Contract page except recent calls. */
export async function contractPageAction(
  params: TenantParams,
  contractId: unknown,
): Promise<ContractsActionResult<ContractPage>> {
  return run('page', params, (ctx) =>
    getContractPage(ctx, ctx.workspace.id, parsed(id, contractId)),
  );
}

/** The Recent calls tab. */
export async function contractCallsAction(
  params: TenantParams,
  contractId: unknown,
): Promise<ContractsActionResult<ContractCall[]>> {
  return run('calls', params, (ctx) =>
    listContractCalls(ctx, ctx.workspace.id, parsed(id, contractId)),
  );
}

/** New contract (`contracts:publish`). The service validates the input. */
export async function createContractAction(
  params: TenantParams,
  input: unknown,
): Promise<ContractsActionResult<ContractDetail>> {
  return run('create', params, (ctx) =>
    createContract(ctx, ctx.workspace.id, input as Parameters<typeof createContract>[2]),
  );
}

/** New version (`contracts:publish`). The service validates the input. */
export async function publishContractVersionAction(
  params: TenantParams,
  contractId: unknown,
  input: unknown,
): Promise<ContractsActionResult<ContractDetail>> {
  return run('publish', params, (ctx) =>
    publishContractVersion(
      ctx,
      ctx.workspace.id,
      parsed(id, contractId),
      input as Parameters<typeof publishContractVersion>[3],
    ),
  );
}

/** Deprecate (`contracts:write`): the gateway refuses new calls. */
export async function deprecateContractAction(
  params: TenantParams,
  contractId: unknown,
): Promise<ContractsActionResult<ContractDetail>> {
  return run('deprecate', params, (ctx) =>
    deprecateContract(ctx, ctx.workspace.id, parsed(id, contractId)),
  );
}

/** Reactivate (`contracts:write`). */
export async function reactivateContractAction(
  params: TenantParams,
  contractId: unknown,
): Promise<ContractsActionResult<ContractDetail>> {
  return run('reactivate', params, (ctx) =>
    reactivateContract(ctx, ctx.workspace.id, parsed(id, contractId)),
  );
}

/** Grant to an agent (`contracts:write`); high risk needs `confirmHighRisk`. */
export async function grantContractToAgentAction(
  params: TenantParams,
  input: unknown,
): Promise<ContractsActionResult<ContractDetail>> {
  return run('grant_agent', params, (ctx) => {
    const { contractId, granteeId, confirmHighRisk } = parsed(grantInput, input);
    return grantContractToAgent(ctx, ctx.workspace.id, contractId, granteeId, {
      ...(confirmHighRisk === undefined ? {} : { confirmHighRisk }),
    });
  });
}

/** Revoke from an agent (`contracts:write`). */
export async function revokeContractFromAgentAction(
  params: TenantParams,
  input: unknown,
): Promise<ContractsActionResult<ContractDetail>> {
  return run('revoke_agent', params, (ctx) => {
    const { contractId, granteeId } = parsed(revokeInput, input);
    return revokeContractFromAgent(ctx, ctx.workspace.id, contractId, granteeId);
  });
}

/** Add to an API key's allow-list (`api_keys:manage`, D-41); high risk needs `confirmHighRisk`. */
export async function grantContractToApiKeyAction(
  params: TenantParams,
  input: unknown,
): Promise<ContractsActionResult<ApiKeyContractAccess>> {
  return run('grant_key', params, (ctx) => {
    const { contractId, granteeId, confirmHighRisk } = parsed(grantInput, input);
    return grantContractToApiKey(ctx, ctx.workspace.id, contractId, granteeId, {
      ...(confirmHighRisk === undefined ? {} : { confirmHighRisk }),
    });
  });
}

/** Remove from an API key's allow-list (`api_keys:manage`, D-41). */
export async function revokeContractFromApiKeyAction(
  params: TenantParams,
  input: unknown,
): Promise<ContractsActionResult<ApiKeyContractAccess>> {
  return run('revoke_key', params, (ctx) => {
    const { contractId, granteeId } = parsed(revokeInput, input);
    return revokeContractFromApiKey(ctx, ctx.workspace.id, contractId, granteeId);
  });
}
