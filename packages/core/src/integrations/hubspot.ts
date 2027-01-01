// HubSpot help desk channel (D-218): connect a HubSpot account with a private app token, choose
// who replies and which inboxes are answered, and poll it. New guest messages become
// `guest.message.received` events (so the workspace's guest agents answer them, and the `hubspot`
// channel adapter in the engine sends the replies back into the thread); new tickets become
// `hubspot.ticket.created`. Every event goes through gateway.publish() (golden rule 2) with the
// connection as a verified `integration` principal. D-237 keeps the account's channel accounts
// (what WhatsApp, SMS and email message steps send on); D-238 adds instant delivery through
// HubSpot webhooks (hubspot-webhooks.ts), signed with the app's client secret, sealed here.
//
// D-242 adds "Connect with HubSpot" (OAuth, hubspot-oauth.ts): a connection then holds an access
// token and a refresh token, renewed by the token broker; a pasted private app token switches it
// back. D-243 adds CRM write actions (hubspot-actions.ts) as connector contracts.
//
// Managing needs Owner or Admin (`api_keys:manage`, like connections) and writes the ledger in the
// same transaction. The token and the client secret are sealed by the vault before they reach the
// database and are never returned or logged; HubSpot's own words never reach the ledger, logs or
// the console, and guest words never reach logs, spans or the ledger (D-95).

import { authorize } from '@weir/auth/authz';
import {
  type HubspotConnectionId,
  hubspotConnections,
  isId,
  hubspotPollTargets as listPollTargets,
  newId,
  type OrgId,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import {
  type FetchLike,
  getHubspotAccount,
  HubspotAuthError,
  type HubspotOAuthClient,
  type HubspotOptions,
  IntegrationHttpError,
  incomingMessagesAfter,
  listChangedThreads,
  listHubspotChannelAccounts,
  listHubspotInboxes,
  listHubspotUsers,
  listNewTickets,
  listThreadMessages,
  revokeHubspotRefreshToken,
  withHubspotAccess,
} from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  type AgentInboxOption,
  Conflict,
  type CreateHubspotConnectionInput,
  createHubspotConnectionSchema,
  HUBSPOT_SEND_CHANNELS,
  type HubspotChannelAccount,
  type HubspotConnectionView,
  type HubspotSendConnection,
  type HubspotTokenInspection,
  hubspotInboxKey,
  hubspotInboxScope,
  hubspotReadsInbox,
  hubspotReadsNoInbox,
  hubspotRefreshTokenPurpose,
  hubspotSendAccounts,
  hubspotTokenPurpose,
  hubspotWebhookSecretPurpose,
  INBOX_KEY_PATTERN,
  INTEGRATION_COPY,
  type InspectHubspotTokenInput,
  inspectHubspotTokenSchema,
  NotFound,
  readHubspotChannelAccounts,
  type UpdateHubspotConnectionInput,
  updateHubspotConnectionSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, eq } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import type { IntegrationActor } from './actor';
import { deprecateHubspotActionContracts } from './hubspot-actions';
import {
  coreHubspotBroker,
  type HubspotPollDeps,
  type HubspotPollTargetRef,
  openReader,
  publishThreadMessages,
  publishTicket,
  recordFailure,
  refreshChannelsIfStale,
} from './hubspot-read';
import { listViews, viewOf } from './hubspot-view';

export type { HubspotPollDeps, HubspotPollTargetRef } from './hubspot-read';

const COPY = INTEGRATION_COPY.hubspot;

export type { IntegrationActor } from './actor';

export interface HubspotDeps {
  /** Seals and opens the token (SEC-03). */
  vault: Vault;
  /** D-242: the HubSpot app, to renew and revoke OAuth tokens (null: not set up). */
  oauth?: HubspotOAuthClient | null;
  /** Tests only: HubSpot's OAuth API. */
  oauthBaseUrl?: string;
  /** Tests only: HubSpot's API. */
  fetch?: FetchLike;
  baseUrl?: string;
  /** Defaults to the system clock. */
  now?: () => Date;
}

function assertAccess(actor: IntegrationActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function assertConnectionId(id: string): asserts id is HubspotConnectionId {
  if (!isId('hsc', id)) throw new NotFound(COPY.notFound);
}

const optionsOf = (deps: Pick<HubspotDeps, 'fetch' | 'baseUrl'>): HubspotOptions => ({
  ...(deps.fetch ? { fetch: deps.fetch } : {}),
  ...(deps.baseUrl ? { baseUrl: deps.baseUrl } : {}),
});

/** What a person sees when HubSpot refuses or cannot be reached (never HubSpot's words). */
function hubspotProblem(error: unknown): ValidationFailed {
  if (error instanceof HubspotAuthError && error.reason !== 'gone') {
    const message = error.reason === 'refused' ? COPY.oauthRefused : COPY.oauthNotConfigured;
    return new ValidationFailed(message, [{ path: 'token', message }]);
  }
  if (error instanceof IntegrationHttpError) {
    const message =
      error.code === 'unauthorized'
        ? COPY.tokenRefused
        : error.code === 'forbidden'
          ? COPY.scopeMissing(error.missingScope ?? 'conversations.read')
          : error.code === 'rate_limited'
            ? COPY.rateLimited
            : COPY.unreachable;
    return new ValidationFailed(message, [{ path: 'token', message }]);
  }
  return new ValidationFailed(COPY.unreachable, [{ path: 'token', message: COPY.unreachable }]);
}

async function inspect(token: string, deps: HubspotDeps): Promise<HubspotTokenInspection> {
  const options = optionsOf(deps);
  try {
    const account = await getHubspotAccount(token, options);
    const [users, inboxes, channelAccounts] = await Promise.all([
      listHubspotUsers(token, options),
      listHubspotInboxes(token, options),
      listHubspotChannelAccounts(token, options),
    ]);
    return { ...account, users, inboxes, channelAccounts };
  } catch (error) {
    throw hubspotProblem(error);
  }
}

/** Step 1 in the console: checks a token and lists its account's users and inboxes. */
export async function inspectHubspotToken(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: InspectHubspotTokenInput,
  deps: HubspotDeps,
): Promise<HubspotTokenInspection> {
  assertAccess(actor, workspaceId);
  const { token } = parseInput(inspectHubspotTokenSchema, input, COPY.token);
  return inspect(token, deps);
}

/** The workspace's HubSpot connections, oldest first. */
export async function listHubspotConnections(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
): Promise<HubspotConnectionView[]> {
  assertAccess(actor, workspaceId);
  return withTenant(actor.tenant, (tx) => listViews(tx, workspaceId));
}

/**
 * D-237: the connections a flow's WhatsApp, SMS or email step may send through, oldest first,
 * with the accounts of those channels in the inboxes each answers. Names and IDs only (no
 * secrets), so any member of the workspace may read them for the flow builder.
 */
export async function listHubspotSendConnections(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
): Promise<HubspotSendConnection[]> {
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const rows = await withTenant(tenant, (tx) =>
    tx
      .select({
        id: hubspotConnections.id,
        name: hubspotConnections.name,
        status: hubspotConnections.status,
        inboxIds: hubspotConnections.inboxIds,
        allInboxes: hubspotConnections.allInboxes,
        channelAccounts: hubspotConnections.channelAccounts,
      })
      .from(hubspotConnections)
      .where(eq(hubspotConnections.workspaceId, workspaceId))
      .orderBy(asc(hubspotConnections.createdAt), asc(hubspotConnections.id)),
  );
  return rows.map((row) => {
    const accounts = readHubspotChannelAccounts(row.channelAccounts);
    return {
      id: row.id,
      name: row.name,
      status: row.status,
      accounts: HUBSPOT_SEND_CHANNELS.flatMap((kind) =>
        hubspotSendAccounts(accounts, hubspotInboxScope(row), kind).map((account) => ({
          id: account.id,
          kind,
          name: account.name,
        })),
      ),
    };
  });
}

function pickReplyAs(inspection: HubspotTokenInspection, replyAs: string) {
  const user = inspection.users.find((u) => u.actorId === replyAs);
  if (!user)
    throw new ValidationFailed(COPY.replyAsUnknown, [
      { path: 'replyAs', message: COPY.replyAsUnknown },
    ]);
  return user;
}

function checkInboxes(inspection: HubspotTokenInspection, inboxIds: readonly string[]): string[] {
  const known = new Set(inspection.inboxes.map((i) => i.id));
  if (inboxIds.some((id) => !known.has(id))) {
    throw new ValidationFailed(COPY.inboxUnknown, [
      { path: 'inboxIds', message: COPY.inboxUnknown },
    ]);
  }
  return [...new Set(inboxIds)];
}

const seal = (deps: HubspotDeps, orgId: OrgId, id: string, token: string) =>
  deps.vault.encrypt({ orgId, purpose: hubspotTokenPurpose(id) }, token);

/** Opens a connection's stored token (a private app token, or an OAuth access token as stored). */
export function openHubspotToken(
  vault: Vault,
  orgId: string,
  connectionId: string,
  tokenEnc: string,
): Promise<string> {
  return vault.decrypt({ orgId, purpose: hubspotTokenPurpose(connectionId) }, tokenEnc);
}

/**
 * Connects a HubSpot account to `workspaceId`. Reading starts now: nothing that arrived before is
 * answered. Throws ValidationFailed for a bad input or a token HubSpot refuses, and Conflict when
 * the account is already connected to the workspace.
 */
export async function createHubspotConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: CreateHubspotConnectionInput,
  deps: HubspotDeps,
): Promise<HubspotConnectionView> {
  assertAccess(actor, workspaceId);
  const parsed = parseInput(
    createHubspotConnectionSchema,
    input,
    'HubSpot could not be connected. Fix the fields listed in errors and try again.',
  );
  const inspection = await inspect(parsed.token, deps);
  const user = pickReplyAs(inspection, parsed.replyAs);
  // D-356: every inbox is stored as its own choice, never as an empty list.
  const inboxIds = parsed.allInboxes ? [] : checkInboxes(inspection, parsed.inboxIds);
  const { tenant } = actor;
  const id = newId('hsc');
  const tokenEnc = await seal(deps, tenant.orgId, id, parsed.token);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  return span('hubspot_connection.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [taken] = await tx
        .select({ id: hubspotConnections.id })
        .from(hubspotConnections)
        .where(
          and(
            eq(hubspotConnections.workspaceId, workspaceId),
            eq(hubspotConnections.portalId, inspection.portalId),
          ),
        );
      if (taken) throw new Conflict(COPY.portalTaken);
      await tx.insert(hubspotConnections).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        name: parsed.name,
        portalId: inspection.portalId,
        uiDomain: inspection.uiDomain,
        tokenEnc,
        replyAsActor: user.actorId,
        replyAsName: user.name,
        inboxIds,
        allInboxes: parsed.allInboxes,
        tickets: parsed.tickets,
        handoff: parsed.handoff,
        messagesAfter: now,
        ticketsAfter: now,
        channelAccounts: inspection.channelAccounts,
        channelsReadAt: now,
        createdBy: tenant.userId ?? null,
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'integration.connected',
        actor: tenant.actor,
        subject: { kind: 'hubspot_connection', id },
        summary: `HubSpot account “${parsed.name}” connected`,
        payload: {
          kind: 'hubspot',
          portalId: inspection.portalId,
          inboxes: parsed.allInboxes ? 'all' : inboxIds.length,
          tickets: parsed.tickets,
          handoff: parsed.handoff,
        },
      });
      return viewOf(tx, workspaceId, id);
    }),
  );
}

/** D-242: the token broker for console calls (renews an OAuth token when it must). */
const brokerOf = (deps: HubspotDeps) =>
  coreHubspotBroker(
    {
      vault: deps.vault,
      oauth: deps.oauth ?? null,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.oauthBaseUrl ? { baseUrl: deps.oauthBaseUrl } : {}),
    },
    { now: deps.now ?? (() => new Date()) },
  );

/** Inspects a connection's account with its stored token, renewed first when it must be. */
async function inspectStored(
  orgId: OrgId,
  workspaceId: WorkspaceId,
  connectionId: HubspotConnectionId,
  deps: HubspotDeps,
): Promise<HubspotTokenInspection> {
  try {
    return await withHubspotAccess(
      brokerOf(deps),
      { orgId, workspaceId, connectionId },
      async (token) => {
        const options = optionsOf(deps);
        const account = await getHubspotAccount(token, options);
        const [users, inboxes, channelAccounts] = await Promise.all([
          listHubspotUsers(token, options),
          listHubspotInboxes(token, options),
          listHubspotChannelAccounts(token, options),
        ]);
        return { ...account, users, inboxes, channelAccounts };
      },
    );
  } catch (error) {
    if (error instanceof HubspotAuthError && error.reason === 'gone') {
      throw new NotFound(COPY.notFound);
    }
    throw hubspotProblem(error);
  }
}

/** The users and inboxes of a connected account, read live (for the edit form). */
export async function hubspotConnectionOptions(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  deps: HubspotDeps,
): Promise<HubspotTokenInspection> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  await withTenant(actor.tenant, async (tx) => {
    const [found] = await tx
      .select({ id: hubspotConnections.id })
      .from(hubspotConnections)
      .where(
        and(
          eq(hubspotConnections.id, connectionId),
          eq(hubspotConnections.workspaceId, workspaceId),
        ),
      );
    if (!found) throw new NotFound(COPY.notFound);
  });
  const inspection = await inspectStored(actor.tenant.orgId, workspaceId, connectionId, deps);
  // D-237: what was just read is the account's current channels; keep them for message steps.
  await storeChannelAccounts(actor.tenant, connectionId, inspection.channelAccounts, deps);
  return inspection;
}

/**
 * D-355: the inboxes an agent can be limited to: those each HubSpot connection of the workspace
 * reads (every inbox of the account when it reads all, D-356), read live for their
 * names. Any member who can see agents may list them. A connection HubSpot cannot list just now
 * offers its chosen inbox IDs without names, and `unavailable` says so.
 */
export async function hubspotInboxOptions(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  deps: HubspotDeps,
): Promise<{ options: AgentInboxOption[]; unavailable: boolean }> {
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
  const rows = await withTenant(actor.tenant, (tx) =>
    tx
      .select({
        id: hubspotConnections.id,
        name: hubspotConnections.name,
        portalId: hubspotConnections.portalId,
        inboxIds: hubspotConnections.inboxIds,
        allInboxes: hubspotConnections.allInboxes,
      })
      .from(hubspotConnections)
      .where(eq(hubspotConnections.workspaceId, workspaceId))
      .orderBy(asc(hubspotConnections.name)),
  );
  let unavailable = false;
  const options: AgentInboxOption[] = [];
  for (const row of rows) {
    let inboxes: { id: string; name: string }[];
    try {
      const inspection = await inspectStored(actor.tenant.orgId, workspaceId, row.id, deps);
      // D-356: an empty list reads no inbox; every inbox is its own setting.
      const scope = hubspotInboxScope(row);
      inboxes = inspection.inboxes.filter((inbox) => hubspotReadsInbox(scope, inbox.id));
    } catch {
      unavailable = true;
      inboxes = row.inboxIds.map((id) => ({ id, name: `Inbox ${id}` }));
    }
    for (const inbox of inboxes) {
      const key = hubspotInboxKey(row.portalId, inbox.id);
      if (INBOX_KEY_PATTERN.test(key))
        options.push({ key, name: inbox.name, connection: row.name });
    }
  }
  return { options, unavailable };
}

/** Saves channel accounts as read now (HubSpot's state, not a setting: no ledger entry). */
async function storeChannelAccounts(
  tenant: TenantCtx,
  connectionId: HubspotConnectionId,
  accounts: HubspotChannelAccount[],
  deps: Pick<HubspotDeps, 'now'>,
): Promise<void> {
  await withTenant(tenant, (tx) =>
    tx
      .update(hubspotConnections)
      .set({
        channelAccounts: accounts,
        channelsReadAt: (deps.now ?? (() => new Date()))().toISOString(),
      })
      .where(eq(hubspotConnections.id, connectionId)),
  );
}

/**
 * Changes a connection: its name, token (same account), reply-as user, inboxes, switches, or
 * pauses and resumes it. Resuming (or a new token for a failed connection) reads from now on, so
 * messages that arrived while it was stopped are not answered.
 */
export async function updateHubspotConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  input: UpdateHubspotConnectionInput,
  deps: HubspotDeps,
): Promise<HubspotConnectionView> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  const parsed = parseInput(
    updateHubspotConnectionSchema,
    input,
    'The HubSpot connection could not be changed. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const current = await withTenant(tenant, (tx) =>
    tx
      .select()
      .from(hubspotConnections)
      .where(
        and(
          eq(hubspotConnections.id, connectionId),
          eq(hubspotConnections.workspaceId, workspaceId),
        ),
      )
      .then((rows) => rows[0]),
  );
  if (!current) throw new NotFound(COPY.notFound);

  const needsHubspot =
    parsed.token !== undefined || parsed.replyAs !== undefined || parsed.inboxIds !== undefined;
  const inspection = parsed.token
    ? await inspect(parsed.token, deps)
    : needsHubspot
      ? await inspectStored(tenant.orgId, workspaceId, connectionId, deps)
      : null;
  if (inspection && inspection.portalId !== current.portalId) {
    const message = COPY.otherAccount;
    throw new ValidationFailed(message, [{ path: 'token', message }]);
  }
  // D-242: a pasted private app token replaces "Connect with HubSpot"; the old refresh token is
  // revoked once the change is saved.
  const leavingOAuth = parsed.token !== undefined && current.authKind === 'oauth';
  const user =
    inspection && parsed.replyAs !== undefined ? pickReplyAs(inspection, parsed.replyAs) : null;
  const inboxIds =
    inspection && parsed.inboxIds !== undefined ? checkInboxes(inspection, parsed.inboxIds) : null;
  // D-356: a change to the inboxes must leave every inbox, or at least one chosen inbox. Choosing
  // every inbox clears the list, so turning it off later never falls back to an old choice.
  const allInboxes = parsed.allInboxes ?? current.allInboxes;
  const nextInboxIds = allInboxes ? [] : (inboxIds ?? current.inboxIds);
  const inboxesChanged = parsed.allInboxes !== undefined || parsed.inboxIds !== undefined;
  if (inboxesChanged && !allInboxes && nextInboxIds.length === 0) {
    throw new ValidationFailed(COPY.inboxesNeeded, [
      { path: 'inboxIds', message: COPY.inboxesNeeded },
    ]);
  }
  // D-356: a connection that read no inbox starts reading now, so the backlog is never answered.
  const firstInboxes = inboxesChanged && !current.allInboxes && current.inboxIds.length === 0;
  const tokenEnc = parsed.token ? await seal(deps, tenant.orgId, connectionId, parsed.token) : null;

  // D-238: webhooks need the app's client secret, pasted now or stored before; turning them off
  // deletes the stored secret.
  const webhooks = parsed.webhooks ?? current.webhooks;
  if (webhooks && !parsed.appSecret && !current.webhookSecretEnc) {
    throw new ValidationFailed(COPY.appSecretNeeded, [
      { path: 'appSecret', message: COPY.appSecretNeeded },
    ]);
  }
  const webhookSecretEnc =
    webhooks && parsed.appSecret
      ? await deps.vault.encrypt(
          { orgId: tenant.orgId, purpose: hubspotWebhookSecretPurpose(connectionId) },
          parsed.appSecret,
        )
      : undefined;

  // D-313: only "Connect with HubSpot" connections receive the app's workflow action calls.
  const workflowActions = parsed.workflowActions ?? current.workflowActions;
  if (parsed.workflowActions !== undefined && current.authKind !== 'oauth') {
    const message = COPY.workflowActionsOAuthOnly;
    throw new ValidationFailed(message, [{ path: 'workflowActions', message }]);
  }

  // A paused connection stays paused when its token is replaced; a failed one becomes active.
  const status =
    parsed.status ?? (parsed.token && current.status === 'failed' ? 'active' : current.status);
  const restarting = status === 'active' && current.status !== 'active';

  return span('hubspot_connection.update', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const changes = {
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(tokenEnc ? { tokenEnc, uiDomain: inspection?.uiDomain ?? current.uiDomain } : {}),
        ...(leavingOAuth
          ? {
              authKind: 'private_app' as const,
              refreshTokenEnc: null,
              tokenExpiresAt: null,
              scopes: [],
            }
          : {}),
        ...(user ? { replyAsActor: user.actorId, replyAsName: user.name } : {}),
        ...(inboxesChanged ? { inboxIds: nextInboxIds } : {}),
        ...(allInboxes !== current.allInboxes ? { allInboxes } : {}),
        ...(parsed.tickets !== undefined ? { tickets: parsed.tickets } : {}),
        ...(parsed.handoff !== undefined ? { handoff: parsed.handoff } : {}),
        ...(status !== current.status ? { status } : {}),
        ...(webhooks !== current.webhooks ? { webhooks } : {}),
        ...(workflowActions !== current.workflowActions ? { workflowActions } : {}),
        ...(webhookSecretEnc ? { webhookSecretEnc } : {}),
        ...(!webhooks && current.webhookSecretEnc ? { webhookSecretEnc: null } : {}),
        ...(restarting ? { messagesAfter: now, ticketsAfter: now, lastError: null } : {}),
        ...(firstInboxes && !restarting ? { messagesAfter: now } : {}),
        // D-237: a fresh read of the account brings its current channel accounts.
        ...(inspection ? { channelAccounts: inspection.channelAccounts, channelsReadAt: now } : {}),
      };
      const changed = Object.keys(changes).filter(
        (k) =>
          ![
            'messagesAfter',
            'ticketsAfter',
            'lastError',
            'uiDomain',
            'replyAsName',
            'channelAccounts',
            'channelsReadAt',
            'refreshTokenEnc',
            'tokenExpiresAt',
            'scopes',
          ].includes(k) &&
          !(k === 'webhookSecretEnc' && changesWebhooks(webhooks, current.webhooks)),
      );
      if (changed.length > 0) {
        await tx
          .update(hubspotConnections)
          .set(changes)
          .where(eq(hubspotConnections.id, connectionId));
        await append(tx, tenant, {
          workspaceId,
          type: 'integration.updated',
          actor: tenant.actor,
          subject: { kind: 'hubspot_connection', id: connectionId },
          summary:
            status !== current.status
              ? `HubSpot account “${parsed.name ?? current.name}” ${status === 'paused' ? 'paused' : 'resumed'}`
              : webhooks !== current.webhooks
                ? `HubSpot account “${parsed.name ?? current.name}”: instant delivery turned ${webhooks ? 'on' : 'off'}`
                : workflowActions !== current.workflowActions
                  ? `HubSpot account “${parsed.name ?? current.name}”: HubSpot workflows ${workflowActions ? 'may' : 'may no longer'} create Weir events`
                  : `HubSpot account “${parsed.name ?? current.name}” changed`,
          payload: {
            kind: 'hubspot',
            changed: changed.map((k) =>
              k === 'tokenEnc' ? 'token' : k === 'webhookSecretEnc' ? 'appSecret' : k,
            ),
          },
        });
      }
      return viewOf(tx, workspaceId, connectionId);
    }),
  ).then(async (view) => {
    if (leavingOAuth && current.refreshTokenEnc) {
      await revokeQuietly(tenant.orgId, connectionId, current.refreshTokenEnc, deps);
    }
    return view;
  });
}

/**
 * Revokes an OAuth refresh token where HubSpot allows, after the change that dropped it was
 * saved. Best effort: a failure changes nothing (the connection is already gone or switched),
 * and the token is never logged.
 */
async function revokeQuietly(
  orgId: OrgId,
  connectionId: HubspotConnectionId,
  refreshTokenEnc: string,
  deps: Pick<HubspotDeps, 'vault' | 'oauth' | 'fetch' | 'oauthBaseUrl'>,
): Promise<boolean> {
  if (!deps.oauth) return false;
  try {
    const refreshToken = await deps.vault.decrypt(
      { orgId, purpose: hubspotRefreshTokenPurpose(connectionId) },
      refreshTokenEnc,
    );
    await revokeHubspotRefreshToken(deps.oauth, refreshToken, {
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.oauthBaseUrl ? { baseUrl: deps.oauthBaseUrl } : {}),
    });
    return true;
  } catch {
    return false;
  }
}

/** True when the webhook switch itself changes (the secret change is then part of it). */
const changesWebhooks = (next: boolean, current: boolean) => next !== current;

/**
 * Disconnects a HubSpot account. Its events and replies stay; nothing more is read or sent. D-243:
 * the contracts of its CRM actions are deprecated. D-242: an OAuth refresh token is revoked
 * afterwards where HubSpot allows (`deps` with the HubSpot app); the result says whether it was.
 */
export async function deleteHubspotConnection(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  connectionId: string,
  deps?: Pick<HubspotDeps, 'vault' | 'oauth' | 'fetch' | 'oauthBaseUrl'>,
): Promise<{ revoked: boolean }> {
  assertAccess(actor, workspaceId);
  assertConnectionId(connectionId);
  const { tenant } = actor;
  const removed = await withTenant(tenant, async (tx) => {
    const [found] = await tx
      .select({ id: hubspotConnections.id })
      .from(hubspotConnections)
      .where(
        and(
          eq(hubspotConnections.id, connectionId),
          eq(hubspotConnections.workspaceId, workspaceId),
        ),
      )
      .for('update');
    if (!found) throw new NotFound(COPY.notFound);
    const actions = await deprecateHubspotActionContracts(tx, tenant, workspaceId, connectionId);
    const [row] = await tx
      .delete(hubspotConnections)
      .where(eq(hubspotConnections.id, connectionId))
      .returning({
        name: hubspotConnections.name,
        portalId: hubspotConnections.portalId,
        authKind: hubspotConnections.authKind,
        refreshTokenEnc: hubspotConnections.refreshTokenEnc,
      });
    if (!row) throw new NotFound(COPY.notFound);
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.disconnected',
      actor: tenant.actor,
      subject: { kind: 'hubspot_connection', id: connectionId },
      summary: `HubSpot account “${row.name}” disconnected`,
      payload: {
        kind: 'hubspot',
        portalId: row.portalId,
        authKind: row.authKind,
        ...(actions > 0 ? { actions } : {}),
      },
    });
    return row;
  });
  if (removed.authKind !== 'oauth' || !removed.refreshTokenEnc || !deps) return { revoked: false };
  return {
    revoked: await revokeQuietly(tenant.orgId, connectionId, removed.refreshTokenEnc, deps),
  };
}

// ---------------------------------------------------------------------------------------------
// Polling (the engine's `hubspot.poll_connection` job)

/** Active connections for the cron fan-out (IDs only). */
export async function hubspotPollTargets(): Promise<HubspotPollTargetRef[]> {
  return listPollTargets();
}

export interface HubspotPollResult {
  /** `gone` when the connection was deleted; only `active` connections are polled again. */
  status: 'active' | 'paused' | 'failed' | 'gone';
  messages: number;
  tickets: number;
  /** D-238: webhooks are on, so the next poll can wait longer. */
  webhooks?: boolean;
  /** The gateway's rate limit stopped this poll: poll again after this many seconds. */
  retryAfterSeconds?: number;
}

/**
 * D-313: how long after the last call of Weir's HubSpot app an OAuth connection still counts as
 * receiving instant delivery, so polling can wait longer. A deployment without the app's webhooks
 * never calls, so its OAuth connections keep the 20-second poll.
 */
export const HUBSPOT_APP_WEBHOOK_FRESH_MS = 24 * 60 * 60_000;

/**
 * D-238: a connection with webhooks on says so, so the next poll can wait longer; D-313: so does an
 * OAuth connection that Weir's HubSpot app called recently.
 */
export function hubspotInstantDelivery(
  row: { webhooks: boolean; authKind: string; lastWebhookAt: string | null },
  now: Date,
): boolean {
  if (row.webhooks) return true;
  if (row.authKind !== 'oauth' || !row.lastWebhookAt) return false;
  return now.getTime() - Date.parse(row.lastWebhookAt) < HUBSPOT_APP_WEBHOOK_FRESH_MS;
}

const webhooksOf = (
  row: { webhooks: boolean; authKind: string; lastWebhookAt: string | null },
  now: Date,
) => (hubspotInstantDelivery(row, now) ? { webhooks: true } : {});

/**
 * How far back each poll reads again. HubSpot's lists are eventually consistent and a message can
 * land in a thread already read, so the cursor trails the poll by this much; what was already
 * published is recognised by its idempotency key and skipped, never published twice.
 */
const OVERLAP_MS = 60_000;

/**
 * Reads one connection's new guest messages and tickets and publishes them. On any failure the
 * cursors stay where they were, so nothing is skipped; messages and tickets already published are
 * recognised by their idempotency keys and not published again. The gateway's rate limit ends the
 * poll at the first item it refuses, and that item's cursor stays where it was too.
 */
export async function pollHubspotConnection(
  target: HubspotPollTargetRef,
  deps: HubspotPollDeps,
): Promise<HubspotPollResult> {
  const reader = await openReader(target, deps);
  if ('status' in reader) return { status: reader.status, messages: 0, tickets: 0 };
  const { row, token, options, orgId, workspaceId, connectionId, clock } = reader;

  return span(
    'hubspot.poll',
    { orgId, workspaceId, 'weir.hubspot_connection_id': connectionId },
    async () => {
      const startedAt = clock.now().getTime();
      const messagesAfter = new Date(row.messagesAfter);
      const ticketsAfter = new Date(row.ticketsAfter);
      let newestMessage = messagesAfter.getTime();
      let newestTicket = ticketsAfter.getTime();
      let messages = 0;
      let tickets = 0;
      let retryAfterSeconds: number | undefined;

      try {
        // D-237: the channel accounts, at most hourly, so new SMS or WhatsApp numbers are known.
        await refreshChannelsIfStale(reader);
        const inboxes = hubspotInboxScope(row);
        const threads = await listChangedThreads(token, { after: messagesAfter, inboxes }, options);
        // D-356: while no inbox is read (set-up not finished), the cursor keeps up with the clock,
        // so finishing set-up never answers what arrived before.
        if (hubspotReadsNoInbox(inboxes)) newestMessage = startedAt;
        for (const thread of threads) {
          const all = await listThreadMessages(token, thread.id, options);
          const fresh = incomingMessagesAfter(all, messagesAfter);
          // Threads come oldest first, so a thread read to the end moves the cursor past its
          // latest message (also our own replies: no reason to read the thread again).
          const latest = Date.parse(thread.latestMessageTimestamp ?? '');
          if (Number.isFinite(latest)) newestMessage = Math.max(newestMessage, latest);
          for (const message of fresh) {
            newestMessage = Math.max(newestMessage, Date.parse(message.createdAt));
          }
          const published = await publishThreadMessages(reader, thread, all, fresh);
          messages += published.accepted;
          retryAfterSeconds = published.retryAfterSeconds;
          if (retryAfterSeconds !== undefined) {
            // Threads not read yet may hold messages older than this one, so the cursor stays.
            newestMessage = messagesAfter.getTime();
            break;
          }
        }

        // Tickets share the connection's rate limit, so they wait as well.
        if (row.tickets && retryAfterSeconds === undefined) {
          for (const ticket of await listNewTickets(token, ticketsAfter, options)) {
            newestTicket = Math.max(newestTicket, Date.parse(ticket.createdAt));
            const published = await publishTicket(reader, ticket);
            tickets += published.accepted;
            retryAfterSeconds = published.retryAfterSeconds;
            if (retryAfterSeconds !== undefined) {
              newestTicket = ticketsAfter.getTime();
              break;
            }
          }
        }
      } catch (error) {
        if (!(error instanceof IntegrationHttpError)) throw error;
        const { failed } = await recordFailure(reader, error);
        return {
          status: failed ? 'failed' : 'active',
          messages,
          tickets,
          ...webhooksOf(row, clock.now()),
        };
      }

      // The cursors trail this poll by OVERLAP_MS but never move back.
      const trail = (old: Date, newest: number) =>
        new Date(Math.max(old.getTime(), Math.min(newest, startedAt - OVERLAP_MS))).toISOString();
      await withTenant(reader.base, (tx) =>
        tx
          .update(hubspotConnections)
          .set({
            lastPolledAt: clock.now().toISOString(),
            lastError: null,
            messagesAfter: trail(messagesAfter, newestMessage),
            ticketsAfter: trail(ticketsAfter, newestTicket),
          })
          .where(eq(hubspotConnections.id, connectionId)),
      );
      return {
        status: 'active',
        messages,
        tickets,
        ...webhooksOf(row, clock.now()),
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      };
    },
  );
}
