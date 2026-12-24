'use server';

// Settings > Model providers server actions (T3.3, SPEC FR-48, FR-121, SEC-03, D-117), and the
// decision engines below the providers (D-307, D-309: Jev's API key, its rotation and model). Each re-reads
// the tenant context from the session (D-88) and calls a core service, which authorises
// (`providers:manage`) and validates. The key goes from the form to the service and nowhere else:
// it is never logged, returned or echoed in an error.

import {
  connectProvider,
  type DisconnectedProvider,
  disconnectProvider,
  listDecisionEngineModels,
  rotateDecisionEngineKey,
  rotateProviderKey,
  setDecisionEngineModel,
  setProviderFallback,
  setUpDecisionEngine,
  turnOffDecisionEngine,
} from '@weir/core';
import {
  type DecisionEngineModels,
  type DecisionEngineSummary,
  type DecisionEngineTurnedOff,
  isWeirError,
  type ModelProvidersView,
  type ProviderSummary,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { decisionEngineKeyDeps, providerKeyDeps } from '../server/model-providers';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type ProvidersActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'provider' | 'failed';
      error: string;
      /** Field messages for the dialog (`apiKey`, `endpoint`, `routing`, `provider`, `model`). */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'providers-actions',
});

const SOMETHING_WENT_WRONG = 'Something went wrong. Try again in a moment.';
const KEYS_UNAVAILABLE = "Keys can't be saved right now. Try again in a moment.";

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<ProvidersActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) fields[issue.path || 'form'] ??= issue.message;
      return { ok: false, code: 'invalid', error: error.detail, fields };
    }
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'provider_error') {
        return { ok: false, code: 'provider', error: error.detail };
      }
    }
    const vaultDown =
      error instanceof Error && error.name === 'VaultError' && 'code' in error
        ? error.code === 'vault_unavailable'
        : false;
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'providers action failed',
    );
    return {
      ok: false,
      code: 'failed',
      error: vaultDown ? KEYS_UNAVAILABLE : SOMETHING_WENT_WRONG,
    };
  }
}

const manager = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });

/** Connect: test call, then store the key sealed (FR-121). */
export async function connectProviderAction(
  params: TenantParams,
  input: unknown,
): Promise<ProvidersActionResult<ProviderSummary>> {
  return run('connect', params, (ctx) => connectProvider(manager(ctx), input, providerKeyDeps()));
}

/** Rotate key: the same test call, then replace the stored key (FR-121). */
export async function rotateProviderKeyAction(
  params: TenantParams,
  input: unknown,
): Promise<ProvidersActionResult<ProviderSummary>> {
  return run('rotate', params, (ctx) => rotateProviderKey(manager(ctx), input, providerKeyDeps()));
}

/** Disconnect: clears the key and pauses the agents using it (FR-121). */
export async function disconnectProviderAction(
  params: TenantParams,
  provider: unknown,
): Promise<ProvidersActionResult<DisconnectedProvider>> {
  return run('disconnect', params, (ctx) => disconnectProvider(manager(ctx), provider));
}

/** The fallback model when a provider is unavailable (FR-48, D-21). */
export async function setProviderFallbackAction(
  params: TenantParams,
  input: unknown,
): Promise<ProvidersActionResult<ModelProvidersView['fallback']>> {
  return run('fallback', params, (ctx) => setProviderFallback(manager(ctx), input));
}

/**
 * Set up a decision engine (Jev) with its API key, or add a key to one set up without (D-307,
 * D-309): the key is tested before it is sealed; decision agents show on the Agents page.
 */
export async function setUpDecisionEngineAction(
  params: TenantParams,
  input: unknown,
): Promise<ProvidersActionResult<DecisionEngineSummary>> {
  return run('engine_set_up', params, (ctx) =>
    setUpDecisionEngine(manager(ctx), input, decisionEngineKeyDeps()),
  );
}

/** Rotate a decision engine's API key after the same test call (D-309). */
export async function rotateDecisionEngineKeyAction(
  params: TenantParams,
  input: unknown,
): Promise<ProvidersActionResult<DecisionEngineSummary>> {
  return run('engine_rotate', params, (ctx) =>
    rotateDecisionEngineKey(manager(ctx), input, decisionEngineKeyDeps()),
  );
}

/** The model a decision engine answers with (D-309). */
export async function setDecisionEngineModelAction(
  params: TenantParams,
  input: unknown,
): Promise<ProvidersActionResult<DecisionEngineSummary>> {
  return run('engine_model', params, (ctx) => setDecisionEngineModel(manager(ctx), input));
}

/** The models the engine offers with the organisation's key, for the model select (D-309). */
export async function listDecisionEngineModelsAction(
  params: TenantParams,
  engine: unknown,
): Promise<ProvidersActionResult<DecisionEngineModels>> {
  return run('engine_models', params, (ctx) =>
    listDecisionEngineModels(manager(ctx), engine, decisionEngineKeyDeps()),
  );
}

/** Turn a decision engine off: pauses its active decision agents (D-307). */
export async function turnOffDecisionEngineAction(
  params: TenantParams,
  engine: unknown,
): Promise<ProvidersActionResult<DecisionEngineTurnedOff>> {
  return run('engine_turn_off', params, (ctx) => turnOffDecisionEngine(manager(ctx), engine));
}
