'use server';

// Settings > Integrations server actions (D-218 HubSpot, D-219 Microsoft Teams). Each re-reads
// the tenant context from the session (D-88) and calls a core service, which authorises
// (`api_keys:manage`, Owner and Admin) and validates. The HubSpot token and the Teams webhook URL
// go straight to the vault through core; they are never logged or returned (the views carry
// neither). D-242: the HubSpot app from the environment renews and revokes OAuth tokens; D-243:
// turning a connection's CRM actions on and off. D-350: Stripe connections and their actions.

import {
  createHubspotConnection,
  createStripeConnection,
  createTeamsTarget,
  deleteHubspotConnection,
  deleteStripeConnection,
  deleteTeamsTarget,
  HUBSPOT_INSTALL_COOKIE,
  hubspotConnectionOptions,
  hubspotInstallConfigFromEnv,
  hubspotOAuthClientFromEnv,
  inspectHubspotToken,
  sendTeamsTestCard,
  startHubspotInstall,
  updateHubspotAction,
  updateHubspotConnection,
  updateStripeAction,
  updateStripeConnection,
  updateTeamsTarget,
} from '@weir/core';
import {
  type HubspotConnectionView,
  type HubspotTokenInspection,
  isWeirError,
  NotFound,
  type StripeConnectionView,
  type TeamsTargetView,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger } from '@weir/telemetry';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { webhookBaseUrl } from '../lib/developers/webhook-signing';
import { hubspotInstallCookieOptions } from '../server/hubspot-install';
import { providerKeyDeps } from '../server/model-providers';
import { publicApiUrl } from '../server/public-api-url';
import { getSession } from '../server/session';
import { getTenantContext, type TenantContext, type TenantParams } from '../server/tenant-context';

export type IntegrationActionResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      code: 'not_found' | 'forbidden' | 'invalid' | 'conflict' | 'failed';
      error: string;
      /** Field messages for the forms (`name`, `token`, `replyAs`, `inboxIds`, `url`, `kinds`). */
      fields?: Record<string, string>;
    };

const logger = createLogger({ serviceName: 'weir-console' }).child({
  component: 'integrations-actions',
});

const paramsSchema = z.strictObject({
  org: z.string().min(1).max(100),
  ws: z.string().min(1).max(100),
});

async function run<T>(
  action: string,
  rawParams: unknown,
  body: (ctx: TenantContext) => Promise<T>,
): Promise<IntegrationActionResult<T>> {
  const params = paramsSchema.safeParse(rawParams);
  if (!params.success) return { ok: false, code: 'not_found', error: 'Page not found.' };
  const ctx = await getTenantContext(params.data as TenantParams);
  try {
    return { ok: true, value: await body(ctx) };
  } catch (error) {
    if (error instanceof ValidationFailed) {
      const fields: Record<string, string> = {};
      for (const issue of error.issues) {
        const [first] = issue.path.split('.');
        fields[first || 'form'] ??= issue.message;
      }
      return { ok: false, code: 'invalid', error: error.detail, fields };
    }
    if (isWeirError(error)) {
      if (error.code === 'forbidden') return { ok: false, code: 'forbidden', error: error.detail };
      if (error.code === 'conflict') return { ok: false, code: 'conflict', error: error.detail };
      if (error.code === 'not_found') return { ok: false, code: 'not_found', error: error.detail };
    }
    // Never the error's message: it may quote the third party's answer.
    logger.error(
      { action, orgId: ctx.org.id, err: error instanceof Error ? { name: error.name } : {} },
      'integrations action failed',
    );
    return { ok: false, code: 'failed', error: 'Something went wrong. Try again in a moment.' };
  }
}

const actorOf = (ctx: TenantContext) => ({ tenant: ctx.tenant, role: ctx.role });
const str = (value: unknown) => (typeof value === 'string' ? value : '');
const deps = () => ({ vault: providerKeyDeps().vault, oauth: hubspotOAuthClientFromEnv() });

// ---------------------------------------------------------------------------------------------
// HubSpot (D-218)

/**
 * "Connect with HubSpot" (D-242): seals the state to this session, user, organisation and
 * workspace in a short-lived cookie for the callback, and gives the HubSpot address the browser
 * goes to next (a navigation, not a form post: the console's form-action is 'self').
 */
export async function startHubspotInstallAction(
  params: TenantParams,
): Promise<IntegrationActionResult<{ url: string }>> {
  return run('hubspot install', params, async (ctx) => {
    const config = hubspotInstallConfigFromEnv();
    if (!config) throw new NotFound('Connect with HubSpot is not set up on this Weir.');
    const session = await getSession();
    if (!session) throw new NotFound('Page not found.');
    const { url, cookie } = await startHubspotInstall(
      actorOf(ctx),
      ctx.workspace.id,
      { sessionId: session.session.id, route: { org: ctx.org.slug, ws: ctx.workspace.id } },
      { vault: providerKeyDeps().vault, config },
    );
    (await cookies()).set(
      HUBSPOT_INSTALL_COOKIE,
      cookie,
      hubspotInstallCookieOptions(config.redirectUri),
    );
    return { url };
  });
}

/** Step 1 of Connect: checks a token and lists its users and inboxes. Nothing is stored. */
export async function inspectHubspotTokenAction(
  params: TenantParams,
  input: unknown,
): Promise<IntegrationActionResult<HubspotTokenInspection>> {
  return run('hubspot inspect', params, (ctx) =>
    inspectHubspotToken(actorOf(ctx), ctx.workspace.id, input as never, deps()),
  );
}

export async function createHubspotConnectionAction(
  params: TenantParams,
  input: unknown,
): Promise<IntegrationActionResult<HubspotConnectionView>> {
  return run('hubspot create', params, (ctx) =>
    createHubspotConnection(actorOf(ctx), ctx.workspace.id, input as never, deps()),
  );
}

/** The connected account's users and inboxes, read live for the edit form. */
export async function hubspotConnectionOptionsAction(
  params: TenantParams,
  hubspotConnectionId: unknown,
): Promise<IntegrationActionResult<HubspotTokenInspection>> {
  return run('hubspot options', params, (ctx) =>
    hubspotConnectionOptions(actorOf(ctx), ctx.workspace.id, str(hubspotConnectionId), deps()),
  );
}

/** Changes, pauses, resumes or replaces the token of a connection. */
export async function updateHubspotConnectionAction(
  params: TenantParams,
  hubspotConnectionId: unknown,
  input: unknown,
): Promise<IntegrationActionResult<HubspotConnectionView>> {
  return run('hubspot update', params, (ctx) =>
    updateHubspotConnection(
      actorOf(ctx),
      ctx.workspace.id,
      str(hubspotConnectionId),
      input as never,
      deps(),
    ),
  );
}

/** Disconnects; `revoked` says whether HubSpot was asked to forget an OAuth sign-in (D-242). */
export async function deleteHubspotConnectionAction(
  params: TenantParams,
  hubspotConnectionId: unknown,
): Promise<IntegrationActionResult<{ revoked: boolean }>> {
  return run('hubspot delete', params, (ctx) =>
    deleteHubspotConnection(actorOf(ctx), ctx.workspace.id, str(hubspotConnectionId), deps()),
  );
}

/** Turns a CRM action of a connection on or off, or changes its risk tier or approval (D-243). */
export async function updateHubspotActionAction(
  params: TenantParams,
  hubspotConnectionId: unknown,
  hubspotAction: unknown,
  input: unknown,
): Promise<IntegrationActionResult<HubspotConnectionView>> {
  return run('hubspot action', params, (ctx) =>
    updateHubspotAction(
      actorOf(ctx),
      ctx.workspace.id,
      str(hubspotConnectionId),
      str(hubspotAction),
      input as never,
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Microsoft Teams (D-219)

export async function createTeamsTargetAction(
  params: TenantParams,
  input: unknown,
): Promise<IntegrationActionResult<TeamsTargetView>> {
  return run('teams create', params, (ctx) =>
    createTeamsTarget(actorOf(ctx), ctx.workspace.id, input as never, deps()),
  );
}

/** Renames, replaces the URL of, changes the notices of, pauses or resumes a channel. */
export async function updateTeamsTargetAction(
  params: TenantParams,
  teamsTargetId: unknown,
  input: unknown,
): Promise<IntegrationActionResult<TeamsTargetView>> {
  return run('teams update', params, (ctx) =>
    updateTeamsTarget(actorOf(ctx), ctx.workspace.id, str(teamsTargetId), input as never, deps()),
  );
}

export async function deleteTeamsTargetAction(
  params: TenantParams,
  teamsTargetId: unknown,
): Promise<IntegrationActionResult<null>> {
  return run('teams delete', params, async (ctx) => {
    await deleteTeamsTarget(actorOf(ctx), ctx.workspace.id, str(teamsTargetId));
    return null;
  });
}

/** Posts a test card now; "Open in Weir" points at this console's approvals inbox. */
export async function sendTeamsTestCardAction(
  params: TenantParams,
  teamsTargetId: unknown,
): Promise<IntegrationActionResult<TeamsTargetView>> {
  return run('teams test', params, (ctx) =>
    sendTeamsTestCard(actorOf(ctx), ctx.workspace.id, str(teamsTargetId), {
      ...deps(),
      consoleUrl: process.env.WEIR_CONSOLE_URL ?? process.env.BETTER_AUTH_URL ?? null,
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// Stripe (D-350)

/** The vault seals the key and the signing secret; the endpoint URL is on the hooks host. */
const stripeDeps = () => ({
  vault: providerKeyDeps().vault,
  hooksBaseUrl: webhookBaseUrl({ domain: process.env.WEIR_DOMAIN, apiBaseUrl: publicApiUrl() }),
});

/** Checks the key, creates Weir's webhook endpoint in Stripe and stores both sealed. */
export async function createStripeConnectionAction(
  params: TenantParams,
  input: unknown,
): Promise<IntegrationActionResult<StripeConnectionView>> {
  return run('stripe create', params, (ctx) =>
    createStripeConnection(actorOf(ctx), ctx.workspace.id, input as never, stripeDeps()),
  );
}

/** Renames, changes events, pauses, resumes or replaces the key of a connection. */
export async function updateStripeConnectionAction(
  params: TenantParams,
  stripeConnectionId: unknown,
  input: unknown,
): Promise<IntegrationActionResult<StripeConnectionView>> {
  return run('stripe update', params, (ctx) =>
    updateStripeConnection(
      actorOf(ctx),
      ctx.workspace.id,
      str(stripeConnectionId),
      input as never,
      stripeDeps(),
    ),
  );
}

/** Disconnects; `endpointRemoved` says whether Weir's endpoint in Stripe was deleted. */
export async function deleteStripeConnectionAction(
  params: TenantParams,
  stripeConnectionId: unknown,
): Promise<IntegrationActionResult<{ endpointRemoved: boolean; manualEndpoint: boolean }>> {
  return run('stripe delete', params, (ctx) =>
    deleteStripeConnection(actorOf(ctx), ctx.workspace.id, str(stripeConnectionId), stripeDeps()),
  );
}

/** Turns a built-in Stripe action on or off, or changes its risk tier or approval. */
export async function updateStripeActionAction(
  params: TenantParams,
  stripeConnectionId: unknown,
  stripeAction: unknown,
  input: unknown,
): Promise<IntegrationActionResult<StripeConnectionView>> {
  return run('stripe action', params, (ctx) =>
    updateStripeAction(
      actorOf(ctx),
      ctx.workspace.id,
      str(stripeConnectionId),
      str(stripeAction),
      input as never,
    ),
  );
}
