'use server';

// Data subject requests server actions (T6.2, SPEC FR-95, D-148). Each re-reads the tenant context
// from the session (D-88) and calls a core service, which authorises (`dsar:export` to search and
// export, `dsar:redact` to redact), validates and runs in withTenant(). The subject key travels in
// the action body only, never in a URL, and is never logged. Domain errors become
// `{ ok: false, error }`; nothing else about them reaches the browser.

import {
  type DsarExport,
  type DsarRedaction,
  exportDataSubject,
  redactDataSubject,
  searchDataSubject,
} from '@weir/core';
import { type DsarSearchResult, isWeirError, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { z } from 'zod';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type DsarActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'failed';
      error: string;
      /** Field messages of an invalid request: `q`, `reason`, `confirm`. */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'dsar-actions' });

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<DsarActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) {
        if (issue.path && !fields[issue.path]) fields[issue.path] = issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fields };
    }
    if (isWeirError(error)) {
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
    }
    logger.error(
      {
        action,
        orgId: ctx.org.id,
        workspaceId: ctx.workspace.id,
        err: error instanceof Error ? { name: error.name } : {},
      },
      'dsar action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const actorOf = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });
const query = (input: unknown) =>
  input && typeof input === 'object' ? (input as { q?: unknown }).q : undefined;

/** Counts and most recent mentions of one subject in the workspace. */
export async function searchDsarAction(
  params: TenantParams,
  input: unknown,
): Promise<DsarActionResult<DsarSearchResult>> {
  return run('search', params, (ctx) =>
    searchDataSubject(actorOf(ctx), ctx.workspace.id, query(input)),
  );
}

/** Everything held about the subject, grouped by table; recorded as `dsar.export`. */
export async function exportDsarAction(
  params: TenantParams,
  input: unknown,
): Promise<DsarActionResult<DsarExport>> {
  return run('export', params, (ctx) =>
    exportDataSubject(actorOf(ctx), ctx.workspace.id, query(input)),
  );
}

/** Redacts the subject after the typed confirmation; recorded as `dsar.redaction`. */
export async function redactDsarAction(
  params: TenantParams,
  input: unknown,
): Promise<DsarActionResult<DsarRedaction>> {
  return run('redact', params, (ctx) => redactDataSubject(actorOf(ctx), ctx.workspace.id, input));
}
