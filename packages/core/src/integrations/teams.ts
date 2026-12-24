// Microsoft Teams notifications (D-219): Teams channels (Workflows webhooks) that hear a chosen set
// of notices. The notifier in @weir/db enqueues a `notification.teams` job per matching channel in
// the producer's transaction; the engine calls deliverTeamsNotification() to post the card.
// Deciding stays in the approvals inbox (SPEC §11): a card only links to it.
//
// Managing needs Owner or Admin (`api_keys:manage`) and writes the ledger in the same transaction.
// The webhook URL is a secret (it carries its own signature): it is sealed by the vault, never
// returned or logged, and only its host is shown.

import { authorize } from '@weir/auth/authz';
import {
  isId,
  type NotificationTargetId,
  newId,
  notificationTargets,
  type OrgId,
  organisations,
  type TenantCtx,
  type Tx,
  type WorkspaceId,
  withTenant,
  workspaces,
} from '@weir/db';
import { type FetchLike, IntegrationHttpError, postTeamsCard, teamsCard } from '@weir/integrations';
import { append } from '@weir/ledger';
import {
  type CreateTeamsTargetInput,
  createTeamsTargetSchema,
  INTEGRATION_COPY,
  isNotificationHref,
  NotFound,
  type NotificationTeamsJob,
  notificationTeamsJobSchema,
  parseTeamsWebhookUrl,
  type TeamsNoticeKind,
  type TeamsTargetView,
  teamsTargetSecretPurpose,
  type UpdateTeamsTargetInput,
  updateTeamsTargetSchema,
  ValidationFailed,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, asc, eq } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import type { IntegrationActor } from './actor';

const COPY = INTEGRATION_COPY.teams;

export interface TeamsDeps {
  /** Seals and opens the webhook URL (SEC-03). */
  vault: Vault;
  /** Tests only: the network. */
  fetch?: FetchLike;
  /** The console's public origin, for "Open in Weir" (WEIR_CONSOLE_URL); no button without it. */
  consoleUrl?: string | null;
  now?: () => Date;
}

function assertAccess(actor: IntegrationActor, workspaceId: WorkspaceId): void {
  authorize(actor, 'api_keys:manage');
  if (!actor.tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

function assertTargetId(id: string): asserts id is NotificationTargetId {
  if (!isId('ntt', id)) throw new NotFound(COPY.notFound);
}

const viewColumns = {
  id: notificationTargets.id,
  name: notificationTargets.name,
  urlHost: notificationTargets.urlHost,
  kinds: notificationTargets.kinds,
  status: notificationTargets.status,
  lastDeliveredAt: notificationTargets.lastDeliveredAt,
  lastError: notificationTargets.lastError,
  createdAt: notificationTargets.createdAt,
};

const toView = (
  row: {
    [K in keyof typeof viewColumns]: unknown;
  },
): TeamsTargetView => row as unknown as TeamsTargetView;

async function viewOf(tx: Tx, workspaceId: WorkspaceId, id: NotificationTargetId) {
  const [row] = await tx
    .select(viewColumns)
    .from(notificationTargets)
    .where(and(eq(notificationTargets.id, id), eq(notificationTargets.workspaceId, workspaceId)));
  if (!row) throw new NotFound(COPY.notFound);
  return toView(row);
}

const seal = (vault: Vault, orgId: string, id: string, url: string) =>
  vault.encrypt({ orgId: orgId as OrgId, purpose: teamsTargetSecretPurpose(id) }, url);

const open = (vault: Vault, orgId: string, id: string, sealed: string) =>
  vault.decrypt({ orgId: orgId as OrgId, purpose: teamsTargetSecretPurpose(id) }, sealed);

const hostOf = (url: string) => (parseTeamsWebhookUrl(url)?.hostname ?? '').toLowerCase();

/** The workspace's Teams channels, oldest first. */
export async function listTeamsTargets(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
): Promise<TeamsTargetView[]> {
  assertAccess(actor, workspaceId);
  const rows = await withTenant(actor.tenant, (tx) =>
    tx
      .select(viewColumns)
      .from(notificationTargets)
      .where(
        and(
          eq(notificationTargets.workspaceId, workspaceId),
          eq(notificationTargets.kind, 'teams'),
        ),
      )
      .orderBy(asc(notificationTargets.createdAt), asc(notificationTargets.id)),
  );
  return rows.map(toView);
}

/** Adds a Teams channel. Throws ValidationFailed for a URL off the Workflows hosts. */
export async function createTeamsTarget(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  input: CreateTeamsTargetInput,
  deps: Pick<TeamsDeps, 'vault'>,
): Promise<TeamsTargetView> {
  assertAccess(actor, workspaceId);
  const parsed = parseInput(
    createTeamsTargetSchema,
    input,
    'The Teams channel could not be added. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const id = newId('ntt');
  const urlEnc = await seal(deps.vault, tenant.orgId, id, parsed.url);
  return span('teams_target.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      await tx.insert(notificationTargets).values({
        id,
        orgId: tenant.orgId,
        workspaceId,
        kind: 'teams',
        name: parsed.name,
        urlEnc,
        urlHost: hostOf(parsed.url),
        kinds: parsed.kinds,
        createdBy: tenant.userId ?? null,
      });
      await append(tx, tenant, {
        workspaceId,
        type: 'integration.connected',
        actor: tenant.actor,
        subject: { kind: 'notification_target', id },
        summary: `Teams channel “${parsed.name}” added`,
        payload: { kind: 'teams', host: hostOf(parsed.url), notices: parsed.kinds },
      });
      return viewOf(tx, workspaceId, id);
    }),
  );
}

/** Renames a Teams channel, replaces its URL, changes its notices, or pauses and resumes it. */
export async function updateTeamsTarget(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  targetId: string,
  input: UpdateTeamsTargetInput,
  deps: Pick<TeamsDeps, 'vault'>,
): Promise<TeamsTargetView> {
  assertAccess(actor, workspaceId);
  assertTargetId(targetId);
  const parsed = parseInput(
    updateTeamsTargetSchema,
    input,
    'The Teams channel could not be changed. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  const urlEnc = parsed.url ? await seal(deps.vault, tenant.orgId, targetId, parsed.url) : null;
  return withTenant(tenant, async (tx) => {
    const current = await viewOf(tx, workspaceId, targetId);
    const changes = {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(urlEnc && parsed.url ? { urlEnc, urlHost: hostOf(parsed.url), lastError: null } : {}),
      ...(parsed.kinds !== undefined ? { kinds: parsed.kinds } : {}),
      ...(parsed.status !== undefined ? { status: parsed.status } : {}),
    };
    const changed = Object.keys(changes).filter((k) => k !== 'urlHost' && k !== 'lastError');
    if (changed.length === 0) return current;
    await tx.update(notificationTargets).set(changes).where(eq(notificationTargets.id, targetId));
    const name = parsed.name ?? current.name;
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.updated',
      actor: tenant.actor,
      subject: { kind: 'notification_target', id: targetId },
      summary:
        parsed.status && parsed.status !== current.status
          ? `Teams channel “${name}” ${parsed.status === 'paused' ? 'paused' : 'resumed'}`
          : `Teams channel “${name}” changed`,
      payload: { kind: 'teams', changed: changed.map((k) => (k === 'urlEnc' ? 'url' : k)) },
    });
    return viewOf(tx, workspaceId, targetId);
  });
}

/** Removes a Teams channel; cards already queued for it are dropped. */
export async function deleteTeamsTarget(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  targetId: string,
): Promise<void> {
  assertAccess(actor, workspaceId);
  assertTargetId(targetId);
  const { tenant } = actor;
  await withTenant(tenant, async (tx) => {
    const [row] = await tx
      .delete(notificationTargets)
      .where(
        and(eq(notificationTargets.id, targetId), eq(notificationTargets.workspaceId, workspaceId)),
      )
      .returning({ name: notificationTargets.name });
    if (!row) throw new NotFound(COPY.notFound);
    await append(tx, tenant, {
      workspaceId,
      type: 'integration.disconnected',
      actor: tenant.actor,
      subject: { kind: 'notification_target', id: targetId },
      summary: `Teams channel “${row.name}” removed`,
      payload: { kind: 'teams' },
    });
  });
}

/** Absolute console URL of `path` inside a workspace, or null without a usable console URL. */
function consoleLink(
  consoleUrl: string | null | undefined,
  orgSlug: string,
  workspaceId: string,
  path: string,
): string | null {
  if (!consoleUrl) return null;
  let base: URL;
  try {
    base = new URL(consoleUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
  const origin = base.toString().replace(/\/+$/, '');
  return `${origin}/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceId)}/${path}`;
}

/** "Open in Weir" for a stored notification link (only the D-133 shapes are followed). */
const linkOf = (
  consoleUrl: string | null | undefined,
  orgSlug: string,
  workspaceId: string,
  href: string,
) => (isNotificationHref(href) ? consoleLink(consoleUrl, orgSlug, workspaceId, href) : null);

async function placeOf(tx: Tx, orgId: string, workspaceId: WorkspaceId) {
  const [row] = await tx
    .select({ slug: organisations.slug, workspaceName: workspaces.name })
    .from(workspaces)
    .innerJoin(organisations, eq(organisations.id, workspaces.orgId))
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.orgId, orgId as OrgId)));
  return row ?? null;
}

const failureCopy = (error: IntegrationHttpError) =>
  error.status && !error.retryable ? COPY.refused(error.status) : COPY.unreachable;

/**
 * Posts a test card now and records the outcome on the channel. Throws ValidationFailed with the
 * reason when Teams refuses it or cannot be reached.
 */
export async function sendTeamsTestCard(
  actor: IntegrationActor,
  workspaceId: WorkspaceId,
  targetId: string,
  deps: TeamsDeps,
): Promise<TeamsTargetView> {
  assertAccess(actor, workspaceId);
  assertTargetId(targetId);
  const { tenant } = actor;
  const { urlEnc, place } = await withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({ urlEnc: notificationTargets.urlEnc })
      .from(notificationTargets)
      .where(
        and(eq(notificationTargets.id, targetId), eq(notificationTargets.workspaceId, workspaceId)),
      );
    if (!row) throw new NotFound(COPY.notFound);
    return { urlEnc: row.urlEnc, place: await placeOf(tx, tenant.orgId, workspaceId) };
  });
  const url = await open(deps.vault, tenant.orgId, targetId, urlEnc);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const card = teamsCard({
    title: COPY.testTitle,
    body: COPY.testBody,
    workspaceName: place?.workspaceName ?? 'Weir',
    link: place ? consoleLink(deps.consoleUrl, place.slug, workspaceId, 'approvals') : null,
  });
  let failure: string | null = null;
  try {
    await postTeamsCard(url, card, deps.fetch ? { fetch: deps.fetch } : {});
  } catch (error) {
    if (!(error instanceof IntegrationHttpError)) throw error;
    failure = failureCopy(error);
  }
  const view = await withTenant(tenant, async (tx) => {
    await tx
      .update(notificationTargets)
      .set(failure ? { lastError: failure } : { lastDeliveredAt: now, lastError: null })
      .where(eq(notificationTargets.id, targetId));
    return viewOf(tx, workspaceId, targetId);
  });
  // Thrown after the commit, so the channel keeps the failure it shows.
  if (failure) throw new ValidationFailed(failure, [{ path: 'url', message: failure }]);
  return view;
}

export interface TeamsDeliveryDeps extends TeamsDeps {
  clock?: { now(): Date };
  logger?: Logger;
  signal?: AbortSignal;
}

export type TeamsDeliveryOutcome = 'delivered' | 'skipped' | 'refused';

/**
 * The engine's `notification.teams` job: posts one card. Skips a channel that was removed, paused
 * or no longer hears the kind. A refusal (4xx) is recorded and ends the job; a retryable failure is
 * recorded and rethrown so pg-boss tries again with backoff.
 */
export async function deliverTeamsNotification(
  data: unknown,
  deps: TeamsDeliveryDeps,
): Promise<TeamsDeliveryOutcome> {
  const parsed = notificationTeamsJobSchema.safeParse(data);
  if (!parsed.success) return 'skipped';
  const job: NotificationTeamsJob = parsed.data;
  const workspaceId = job.workspaceId as WorkspaceId;
  const tenant: TenantCtx = {
    orgId: job.orgId as OrgId,
    workspaceIds: [workspaceId],
    actor: { kind: 'system', id: 'notification.teams', label: 'Teams notifications' },
  };
  const now = () => (deps.clock?.now() ?? new Date()).toISOString();
  const found = await withTenant(tenant, async (tx) => {
    const [row] = await tx
      .select({
        urlEnc: notificationTargets.urlEnc,
        kinds: notificationTargets.kinds,
        status: notificationTargets.status,
      })
      .from(notificationTargets)
      .where(
        and(
          eq(notificationTargets.id, job.targetId as NotificationTargetId),
          eq(notificationTargets.workspaceId, workspaceId),
        ),
      );
    if (!row) return null;
    return { ...row, place: await placeOf(tx, job.orgId, workspaceId) };
  });
  if (found?.status !== 'active' || !found.kinds.includes(job.notice.kind as TeamsNoticeKind)) {
    return 'skipped';
  }
  return span(
    'notification.teams',
    { orgId: job.orgId, workspaceId, 'weir.notification_target_id': job.targetId },
    async () => {
      const url = await open(deps.vault, job.orgId, job.targetId, found.urlEnc);
      const card = teamsCard({
        title: job.notice.title,
        body: job.notice.body,
        workspaceName: found.place?.workspaceName ?? 'Weir',
        link: found.place
          ? linkOf(deps.consoleUrl, found.place.slug, workspaceId, job.notice.href)
          : null,
      });
      const record = (set: { lastDeliveredAt?: string; lastError: string | null }) =>
        withTenant(tenant, (tx) =>
          tx
            .update(notificationTargets)
            .set(set)
            .where(eq(notificationTargets.id, job.targetId as NotificationTargetId)),
        );
      try {
        await postTeamsCard(url, card, {
          ...(deps.fetch ? { fetch: deps.fetch } : {}),
          ...(deps.signal ? { signal: deps.signal } : {}),
        });
      } catch (error) {
        if (!(error instanceof IntegrationHttpError)) throw error;
        await record({ lastError: failureCopy(error) });
        deps.logger?.warn(
          { targetId: job.targetId, code: error.code, status: error.status },
          'teams card not delivered',
        );
        if (error.retryable) throw error;
        return 'refused';
      }
      await record({ lastDeliveredAt: now(), lastError: null });
      return 'delivered';
    },
  );
}
