// "Connect with HubSpot" (D-242): HubSpot's OAuth 2.0 authorization code flow from Developers >
// Integrations. Starting it seals a random state, bound to the signed-in session, user,
// organisation and workspace, into a short-lived cookie that only the callback path receives;
// the callback checks all of it before swapping HubSpot's code for tokens. The account comes from
// the token information (`hub_id`), the reply-as user is the person who approved the app (else
// the first user), and every inbox is answered. The same account connected before is moved to
// OAuth instead (its settings stay). Tokens are sealed by the vault and never returned or logged.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { authorize } from '@weir/auth/authz';
import {
  type HubspotConnectionId,
  hubspotConnections,
  newId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  exchangeHubspotCode,
  type FetchLike,
  getHubspotAccount,
  type HubspotOAuthClient,
  hubspotAuthorizeUrl,
  hubspotOAuthClientFromEnv,
  introspectHubspotToken,
  listHubspotChannelAccounts,
  listHubspotInboxes,
  listHubspotUsers,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  HUBSPOT_INSTALL_STATE_PURPOSE,
  HUBSPOT_OAUTH_CALLBACK_PATH,
  HUBSPOT_OAUTH_OPTIONAL_SCOPES,
  HUBSPOT_OAUTH_SCOPES,
  type HubspotConnectionView,
  type HubspotInstallFailure,
  type HubspotInstallState,
  hubspotInstallRouteSchema,
  hubspotInstallStateSchema,
  hubspotRefreshTokenPurpose,
  hubspotTokenPurpose,
  NotFound,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';
import type { IntegrationActor } from './actor';
import { viewOf } from './hubspot-view';

/** D-242: the HubSpot app from the environment, for the workers that renew OAuth tokens. */
export { hubspotOAuthClientFromEnv };

/** The cookie that carries the sealed state from the start to the callback. */
export const HUBSPOT_INSTALL_COOKIE = 'weir_hubspot_install';
/** How long the person has to approve the app in HubSpot. */
export const HUBSPOT_INSTALL_TTL_SECONDS = 600;

export interface HubspotInstallConfig {
  client: HubspotOAuthClient;
  /** This console's callback URL, as registered on the HubSpot app. */
  redirectUri: string;
}

/**
 * "Connect with HubSpot" from the environment: the app (`WEIR_HUBSPOT_CLIENT_ID`,
 * `WEIR_HUBSPOT_CLIENT_SECRET`) and the console's address (`WEIR_CONSOLE_URL`, else
 * `BETTER_AUTH_URL`). Null when any is missing: the button is hidden.
 */
export function hubspotInstallConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): HubspotInstallConfig | null {
  const client = hubspotOAuthClientFromEnv(env);
  const base = (env.WEIR_CONSOLE_URL ?? env.BETTER_AUTH_URL)?.trim();
  if (!client || !base) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return {
    client,
    redirectUri: `${url.origin}${url.pathname.replace(/\/+$/, '')}${HUBSPOT_OAUTH_CALLBACK_PATH}`,
  };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const hex = (value: string) => sha256(value).toString('hex');

/** Constant-time comparison of two strings of any length. */
const sameSecret = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

/** Which workspace a "Connect with HubSpot" cookie is for (the callback resolves it first). */
export function hubspotInstallRoute(
  cookie: string | undefined,
): { org: string; ws: string } | null {
  if (!cookie || cookie.length > 8192) return null;
  const [route] = cookie.split('~');
  if (!route) return null;
  try {
    const parsed = hubspotInstallRouteSchema.safeParse(
      JSON.parse(Buffer.from(route, 'base64url').toString('utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function assertAccess(actor: IntegrationActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

/**
 * Starts "Connect with HubSpot": the address to send the person to, and the cookie value that
 * the callback needs (httpOnly, SameSite=Lax, the callback path only, HUBSPOT_INSTALL_TTL_SECONDS).
 */
export async function startHubspotInstall(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: { sessionId: string; route: { org: string; ws: string } },
  deps: { vault: Vault; config: HubspotInstallConfig; now?: () => Date },
): Promise<{ url: string; cookie: string }> {
  assertAccess(actor, workspaceId);
  const { tenant } = actor;
  if (!tenant.userId) throw new NotFound('Workspace not found.');
  const now = (deps.now ?? (() => new Date()))().getTime();
  const state = randomBytes(32).toString('base64url');
  const sealed = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: HUBSPOT_INSTALL_STATE_PURPOSE },
    JSON.stringify({
      v: 1,
      state,
      session: hex(input.sessionId),
      userId: tenant.userId,
      orgId: tenant.orgId,
      workspaceId,
      exp: now + HUBSPOT_INSTALL_TTL_SECONDS * 1000,
    } satisfies HubspotInstallState),
  );
  const route = Buffer.from(JSON.stringify(hubspotInstallRouteSchema.parse(input.route))).toString(
    'base64url',
  );
  return {
    url: hubspotAuthorizeUrl({
      clientId: deps.config.client.clientId,
      redirectUri: deps.config.redirectUri,
      state,
      scopes: HUBSPOT_OAUTH_SCOPES,
      optionalScopes: HUBSPOT_OAUTH_OPTIONAL_SCOPES,
    }),
    cookie: `${route}~${sealed}`,
  };
}

export type HubspotInstallResult =
  | { ok: true; connection: HubspotConnectionView; created: boolean }
  | { ok: false; reason: HubspotInstallFailure };

export interface HubspotInstallDeps {
  vault: Vault;
  config: HubspotInstallConfig;
  now?: () => Date;
  /** Tests only: HubSpot's APIs. */
  fetch?: FetchLike;
  baseUrl?: string;
}

/** True when the sealed state belongs to this sign-in: same state, session, user and workspace. */
async function checkState(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: { cookie: string; state: string | null; sessionId: string },
  deps: HubspotInstallDeps,
): Promise<boolean> {
  const sealed = input.cookie.split('~')[1];
  if (!sealed || !input.state || input.state.length > 200) return false;
  let opened: HubspotInstallState;
  try {
    const plain = await deps.vault.decrypt(
      { orgId: actor.tenant.orgId, purpose: HUBSPOT_INSTALL_STATE_PURPOSE },
      sealed,
    );
    const parsed = hubspotInstallStateSchema.safeParse(JSON.parse(plain));
    if (!parsed.success) return false;
    opened = parsed.data;
  } catch {
    return false;
  }
  const now = (deps.now ?? (() => new Date()))().getTime();
  return (
    sameSecret(opened.state, input.state) &&
    sameSecret(opened.session, hex(input.sessionId)) &&
    opened.userId === actor.tenant.userId &&
    opened.orgId === actor.tenant.orgId &&
    opened.workspaceId === workspaceId &&
    opened.exp > now
  );
}

/**
 * Finishes "Connect with HubSpot" in the callback: checks the cookie and state, swaps the code for
 * tokens and connects the account (or moves the same account, connected before, to OAuth).
 * Never throws for HubSpot's answers: the result says why it did not finish.
 */
export async function finishHubspotInstall(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: {
    cookie: string;
    state: string | null;
    code: string | null;
    error: string | null;
    sessionId: string;
  },
  deps: HubspotInstallDeps,
): Promise<HubspotInstallResult> {
  assertAccess(actor, workspaceId);
  if (!(await checkState(actor, workspaceId, input, deps))) return { ok: false, reason: 'expired' };
  if (input.error) return { ok: false, reason: 'denied' };
  if (!input.code || input.code.length > 2000) return { ok: false, reason: 'failed' };
  const { tenant } = actor;
  const now = (deps.now ?? (() => new Date()))();
  const options = {
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.baseUrl ? { baseUrl: deps.baseUrl } : {}),
  };

  let tokens: Awaited<ReturnType<typeof exchangeHubspotCode>>;
  let info: Awaited<ReturnType<typeof introspectHubspotToken>>;
  let account: Awaited<ReturnType<typeof getHubspotAccount>>;
  let users: Awaited<ReturnType<typeof listHubspotUsers>>;
  let channelAccounts: Awaited<ReturnType<typeof listHubspotChannelAccounts>>;
  try {
    tokens = await exchangeHubspotCode(
      deps.config.client,
      { code: input.code, redirectUri: deps.config.redirectUri },
      options,
    );
    info = await introspectHubspotToken(deps.config.client, tokens.accessToken, options);
    account = await getHubspotAccount(tokens.accessToken, options);
    [users, , channelAccounts] = await Promise.all([
      listHubspotUsers(tokens.accessToken, options),
      // Inboxes are read to check the conversations scope works; every inbox is answered.
      listHubspotInboxes(tokens.accessToken, options),
      listHubspotChannelAccounts(tokens.accessToken, options),
    ]);
  } catch {
    // Never HubSpot's words; the reason is enough for the page.
    return { ok: false, reason: 'failed' };
  }
  if (account.portalId !== info.portalId) return { ok: false, reason: 'failed' };
  const replyAs = users.find((u) => u.actorId === info.installerActorId) ?? users[0];
  if (!replyAs) return { ok: false, reason: 'no_users' };

  const [existing] = await withTenant(tenant, (tx) =>
    tx
      .select({
        id: hubspotConnections.id,
        name: hubspotConnections.name,
        status: hubspotConnections.status,
        authKind: hubspotConnections.authKind,
      })
      .from(hubspotConnections)
      .where(
        and(
          eq(hubspotConnections.workspaceId, workspaceId),
          eq(hubspotConnections.portalId, info.portalId),
        ),
      ),
  );
  const id: HubspotConnectionId = existing?.id ?? newId('hsc');
  const [tokenEnc, refreshTokenEnc] = await Promise.all([
    deps.vault.encrypt(
      { orgId: tenant.orgId, purpose: hubspotTokenPurpose(id) },
      tokens.accessToken,
    ),
    deps.vault.encrypt(
      { orgId: tenant.orgId, purpose: hubspotRefreshTokenPurpose(id) },
      tokens.refreshToken,
    ),
  ]);
  const credentials = {
    authKind: 'oauth' as const,
    tokenEnc,
    refreshTokenEnc,
    tokenExpiresAt: new Date(now.getTime() + tokens.expiresInSeconds * 1000).toISOString(),
    scopes: info.scopes,
    uiDomain: info.uiDomain ?? account.uiDomain,
    channelAccounts,
    channelsReadAt: now.toISOString(),
  };

  try {
    return await span('hubspot_connection.install', { orgId: tenant.orgId, workspaceId }, () =>
      withTenant(tenant, async (tx): Promise<HubspotInstallResult> => {
        if (existing) {
          const restarting = existing.status === 'failed';
          await tx
            .update(hubspotConnections)
            .set({
              ...credentials,
              ...(restarting
                ? {
                    status: 'active' as const,
                    messagesAfter: now.toISOString(),
                    ticketsAfter: now.toISOString(),
                    lastError: null,
                  }
                : {}),
            })
            .where(eq(hubspotConnections.id, id));
          await append(tx, tenant, {
            workspaceId,
            type: 'integration.updated',
            actor: tenant.actor,
            subject: { kind: 'hubspot_connection', id },
            summary: `HubSpot account “${existing.name}” connected with HubSpot`,
            payload: {
              kind: 'hubspot',
              changed: [
                'token',
                ...(existing.authKind !== 'oauth' ? ['authKind'] : []),
                ...(restarting ? ['status'] : []),
              ],
              authKind: 'oauth',
              scopes: info.scopes.length,
            },
          });
          return { ok: true, connection: await viewOf(tx, workspaceId, id), created: false };
        }
        const name = `HubSpot ${info.portalId}`;
        await tx.insert(hubspotConnections).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name,
          portalId: info.portalId,
          ...credentials,
          replyAsActor: replyAs.actorId,
          replyAsName: replyAs.name,
          // D-356: an install reads no inbox and raises no ticket events until the admin finishes
          // the guided set-up in the console (inboxes, reply-as user, switches).
          inboxIds: [],
          allInboxes: false,
          tickets: false,
          handoff: true,
          messagesAfter: now.toISOString(),
          ticketsAfter: now.toISOString(),
          createdBy: tenant.userId ?? null,
        });
        await append(tx, tenant, {
          workspaceId,
          type: 'integration.connected',
          actor: tenant.actor,
          subject: { kind: 'hubspot_connection', id },
          summary: `HubSpot account “${name}” connected`,
          payload: {
            kind: 'hubspot',
            portalId: info.portalId,
            inboxes: 0,
            tickets: false,
            handoff: true,
            authKind: 'oauth',
            scopes: info.scopes.length,
          },
        });
        return { ok: true, connection: await viewOf(tx, workspaceId, id), created: true };
      }),
    );
  } catch (error) {
    // Connected in the meantime by another sign-in (unique account per workspace).
    if ((error as { cause?: { code?: string } })?.cause?.code === '23505') {
      return { ok: false, reason: 'failed' };
    }
    throw error;
  }
}
