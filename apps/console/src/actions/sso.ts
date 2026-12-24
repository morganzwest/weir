'use server';

// SAML SSO server actions (T7.3, FR-12, D-158): "Continue with SSO" on the sign-in page, and the
// Single sign-on card in Settings > General. Settings actions re-read the tenant context from the
// session (D-88); core authorises (`sso:manage`), validates and writes `sso.updated`.

import {
  addSsoDomain,
  getSsoSettings,
  removeSsoDomain,
  type SsoDomainView,
  type SsoSettings,
  saveSsoConnection,
  startSsoSignIn,
  updateSsoAccess,
  verifySsoDomain,
} from '@weir/core';
import { AUTH_COPY, isWeirError, SSO_COPY, ValidationFailed } from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import { safeNextPath } from '../lib/safe-next-path';
import { getIdentity } from '../server/identity';
import { ssoDeps } from '../server/sso';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

const logger = createLogger({ serviceName: 'weir-console' }).child({ component: 'sso-actions' });

// --- Sign-in ---------------------------------------------------------------------------------

export type SsoStartActionResult = { ok: false; formError?: string; fieldError?: string };

/** Redirects to the IdP for the work email's domain, or says SSO is not set up for it. */
export async function startSsoAction(
  input: unknown,
  next?: string | undefined,
): Promise<SsoStartActionResult> {
  let url: string;
  try {
    const result = await startSsoSignIn(input, safeNextPath(next), await ssoDeps());
    if (result.kind === 'not-configured') return { ok: false, formError: SSO_COPY.notConfigured };
    url = result.url;
  } catch (error) {
    if (error instanceof ValidationFailed) {
      return { ok: false, fieldError: error.issues[0]?.message ?? error.detail };
    }
    logger.error({ err: error instanceof Error ? { name: error.name } : {} }, 'sso start failed');
    return { ok: false, formError: AUTH_COPY.somethingWentWrong };
  }
  redirect(url);
}

// --- Settings > General, Single sign-on --------------------------------------------------------

export type SsoActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      fields?: Record<string, string>;
    };

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<SsoActionResult<T>> {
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
    }
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'sso action failed',
    );
    return { ok: false, code: 'failed', error: AUTH_COPY.somethingWentWrong };
  }
}

const actor = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.member.role });

export async function saveSsoConnectionAction(
  params: unknown,
  input: unknown,
): Promise<SsoActionResult<SsoSettings>> {
  return run('save', params, async (ctx) => {
    await saveSsoConnection(actor(ctx), input);
    return getSsoSettings(actor(ctx), getIdentity().baseUrl);
  });
}

export async function addSsoDomainAction(
  params: unknown,
  input: unknown,
): Promise<SsoActionResult<SsoDomainView>> {
  return run('add-domain', params, (ctx) => addSsoDomain(actor(ctx), input));
}

export async function verifySsoDomainAction(
  params: unknown,
  input: unknown,
): Promise<SsoActionResult<SsoDomainView>> {
  return run('verify-domain', params, (ctx) => verifySsoDomain(actor(ctx), input));
}

export async function removeSsoDomainAction(
  params: unknown,
  input: unknown,
): Promise<SsoActionResult<SsoSettings>> {
  return run('remove-domain', params, async (ctx) => {
    await removeSsoDomain(actor(ctx), input);
    return getSsoSettings(actor(ctx), getIdentity().baseUrl);
  });
}

export async function updateSsoAccessAction(
  params: unknown,
  input: unknown,
): Promise<SsoActionResult<SsoSettings>> {
  return run('access', params, async (ctx) => {
    await updateSsoAccess(actor(ctx), input);
    return getSsoSettings(actor(ctx), getIdentity().baseUrl);
  });
}
