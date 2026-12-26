// Sending approval alerts (D-281, D-282): the engine's `notification.email` and
// `notification.push` workers call these for jobs the notifier's alerts channel queued. Jobs carry
// IDs only; everything is read again here, so an approval decided meanwhile, a member who left or
// a preference turned off sends nothing. An email says the approval's title, its flow, the SLA and
// a link; a browser alert carries a title (the heading and the flow) and a link. Never the context,
// the recommendation, a comment or anything else from the payload. Addresses, endpoints and
// bodies are never logged.

import { approvalAlertEmail, createSmtpSender, type SendEmail } from '@weir/auth/email';
import {
  type ApprovalId,
  type OrgId,
  type PushSubscriptionId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { type FetchLike, IntegrationHttpError, sendWebPush } from '@weir/integrations';
import {
  ALERT_EMAIL_LEADS,
  ALERT_TITLES,
  type ApprovalAlertKind,
  notificationEmailJobSchema,
  notificationPushJobSchema,
  PUSH_COPY,
  PUSH_LIMITS,
  pushAlertTitle,
  pushSubscriptionSecretPurpose,
  readAlertPreferences,
  slaLine,
  vapidKeysFromEnv,
} from '@weir/schemas';
import type { Logger } from '@weir/telemetry';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { and, eq } from 'drizzle-orm';

const { alertPreferences, approvals, flows, members, organisations, pushSubscriptions, users } =
  schema;

export type AlertDeliveryOutcome = 'delivered' | 'skipped' | 'refused' | 'removed';

interface DeliveryClock {
  now(): Date;
}

export interface AlertEmailDeps {
  /** The SMTP sender; null when the engine has no SMTP_URL (jobs are dropped). */
  sendEmail: SendEmail | null;
  /** The console's public origin for "Open in Weir" (WEIR_CONSOLE_URL or BETTER_AUTH_URL). */
  consoleUrl: string | null;
  clock?: DeliveryClock;
  logger?: Logger;
}

export interface PushAlertDeps {
  /** Opens the sealed subscription (SEC-03). */
  vault: Vault;
  /** VAPID keys (WEIR_VAPID_PUBLIC_KEY, WEIR_VAPID_PRIVATE_KEY); null sends nothing. */
  vapid: { publicKey: string; privateKey: string } | null;
  consoleUrl: string | null;
  clock?: DeliveryClock;
  logger?: Logger;
  /** Tests only: the network. */
  fetch?: FetchLike;
  signal?: AbortSignal;
}

/** The engine's SMTP sender from SMTP_URL and EMAIL_FROM, or null when either is missing. */
export function smtpSenderFromEnv(env: Record<string, string | undefined> = process.env) {
  const url = env.SMTP_URL?.trim();
  const from = env.EMAIL_FROM?.trim();
  if (!url || !from) return null;
  return createSmtpSender({ url, from });
}

/** VAPID keys from the environment, or null (D-282). */
export const vapidFromEnv = (env: Record<string, string | undefined> = process.env) =>
  vapidKeysFromEnv(env);

/** `{console}/{org}/{ws}/approvals?approval={apr}`, or null without a usable console origin. */
function approvalLink(
  consoleUrl: string | null,
  orgSlug: string,
  workspaceId: string,
  approvalId: string,
): string | null {
  if (!consoleUrl) return null;
  let base: URL;
  try {
    base = new URL(consoleUrl);
  } catch {
    return null;
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:') return null;
  return `${base.origin}${approvalPath(orgSlug, workspaceId, approvalId)}`;
}

const approvalPath = (orgSlug: string, workspaceId: string, approvalId: string) =>
  `/${encodeURIComponent(orgSlug)}/${encodeURIComponent(workspaceId)}/approvals?approval=${encodeURIComponent(approvalId)}`;

/** Who may be contacted about the VAPID key: the console when it is https, else Weir's site. */
function vapidSubject(consoleUrl: string | null): string {
  try {
    const url = consoleUrl ? new URL(consoleUrl) : null;
    if (url?.protocol === 'https:') return url.origin;
  } catch {
    // fall through
  }
  return 'https://weir.morganwest.me';
}

interface AlertContext {
  approval: {
    title: string;
    flowName: string;
    sla: string;
    slaDueAt: string;
  };
  org: { slug: string; timeZone: string };
  person: { name: string; email: string };
  wants: { email: boolean; push: boolean };
}

/**
 * Everything one alert needs, or null when it should not be sent: the approval is no longer
 * pending, the person is no longer an active member, or they turned this alert off.
 */
async function alertContext(
  tx: Tx,
  job: { orgId: string; workspaceId: string; userId: string; approvalId: string },
  kind: ApprovalAlertKind,
): Promise<AlertContext | null> {
  const [approval] = await tx
    .select({
      status: approvals.status,
      title: approvals.title,
      flowName: flows.name,
      sla: approvals.sla,
      slaDueAt: approvals.slaDueAt,
    })
    .from(approvals)
    .innerJoin(flows, eq(flows.id, approvals.flowId))
    .where(
      and(
        eq(approvals.id, job.approvalId as ApprovalId),
        eq(approvals.workspaceId, job.workspaceId as WorkspaceId),
      ),
    );
  if (approval?.status !== 'pending') return null;
  const [person] = await tx
    .select({ name: users.name, email: users.email, status: members.status })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.orgId, job.orgId as OrgId), eq(members.userId, job.userId as UserId)));
  if (person?.status !== 'active') return null;
  const [org] = await tx
    .select({ slug: organisations.slug, timeZone: organisations.timeZone })
    .from(organisations)
    .where(eq(organisations.id, job.orgId as OrgId));
  if (!org) return null;
  const [saved] = await tx
    .select({ emailKinds: alertPreferences.emailKinds, pushKinds: alertPreferences.pushKinds })
    .from(alertPreferences)
    .where(
      and(
        eq(alertPreferences.orgId, job.orgId as OrgId),
        eq(alertPreferences.userId, job.userId as UserId),
      ),
    );
  const wants = readAlertPreferences(saved);
  return {
    approval,
    org,
    person: { name: person.name, email: person.email },
    wants: { email: wants.email.includes(kind), push: wants.push.includes(kind) },
  };
}

const workerTenant = (
  orgId: string,
  workspaceId: string,
  id: string,
  label: string,
): TenantCtx => ({
  orgId: orgId as OrgId,
  workspaceIds: [workspaceId as WorkspaceId],
  actor: { kind: 'system', id, label },
});

/**
 * The engine's `notification.email` job: sends one alert email. An SMTP failure throws, so
 * pg-boss retries with the queue's backoff; anything that should no longer be sent is skipped.
 */
export async function deliverAlertEmail(
  data: unknown,
  deps: AlertEmailDeps,
): Promise<AlertDeliveryOutcome> {
  const parsed = notificationEmailJobSchema.safeParse(data);
  if (!parsed.success || !deps.sendEmail) return 'skipped';
  const job = parsed.data;
  const tenant = workerTenant(job.orgId, job.workspaceId, 'notification.email', 'Email alerts');
  const context = await withTenant(tenant, (tx) => alertContext(tx, job, job.kind));
  if (!context?.wants.email) return 'skipped';
  const send = deps.sendEmail;
  return span(
    'notification.email',
    { orgId: job.orgId, workspaceId: job.workspaceId, 'weir.approval_id': job.approvalId },
    async () => {
      try {
        await send(
          approvalAlertEmail({
            to: context.person.email,
            name: context.person.name,
            heading: ALERT_TITLES[job.kind],
            lead: ALERT_EMAIL_LEADS[job.kind],
            title: context.approval.title,
            flowName: context.approval.flowName,
            sla: slaLine(context.approval.sla, context.approval.slaDueAt, context.org.timeZone),
            url: approvalLink(deps.consoleUrl, context.org.slug, job.workspaceId, job.approvalId),
          }),
        );
      } catch (error) {
        throw smtpFailure(error);
      }
      return 'delivered' as const;
    },
  );
}

/**
 * The error a failed send rethrows (so pg-boss retries it). SMTP errors often quote the recipient's
 * address, and the span and the job record keep the message, so only the reply code survives
 * (golden rule 8, D-281).
 */
export function smtpFailure(error: unknown): Error {
  const responseCode =
    error && typeof error === 'object' && 'responseCode' in error ? error.responseCode : null;
  const code = typeof responseCode === 'number' ? ` (SMTP ${responseCode})` : '';
  return new Error(`The alert email could not be sent${code}.`);
}

const pushFailure = (error: IntegrationHttpError) =>
  error.status && !error.retryable ? PUSH_COPY.refused(error.status) : PUSH_COPY.unreachable;

/**
 * The engine's `notification.push` job: sends one browser alert to one device. An expired
 * subscription (404, 410) is removed; 429, 5xx and network failures are recorded and rethrown so
 * pg-boss retries; any other refusal is recorded and ends the job.
 */
export async function deliverPushAlert(
  data: unknown,
  deps: PushAlertDeps,
): Promise<AlertDeliveryOutcome> {
  const parsed = notificationPushJobSchema.safeParse(data);
  if (!parsed.success || !deps.vapid) return 'skipped';
  const job = parsed.data;
  const vapid = deps.vapid;
  const tenant = workerTenant(job.orgId, job.workspaceId, 'notification.push', 'Browser alerts');
  const subscriptionId = job.subscriptionId as PushSubscriptionId;
  const found = await withTenant(tenant, async (tx) => {
    const [device] = await tx
      .select({ subscriptionEnc: pushSubscriptions.subscriptionEnc })
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.id, subscriptionId),
          eq(pushSubscriptions.orgId, job.orgId as OrgId),
          eq(pushSubscriptions.userId, job.userId as UserId),
        ),
      );
    if (!device) return null;
    const context = await alertContext(tx, job, job.kind);
    return context?.wants.push ? { device, context } : null;
  });
  if (!found) return 'skipped';
  const now = deps.clock?.now() ?? new Date();
  return span(
    'notification.push',
    { orgId: job.orgId, workspaceId: job.workspaceId, 'weir.approval_id': job.approvalId },
    async () => {
      const opened = JSON.parse(
        await deps.vault.decrypt(
          { orgId: job.orgId as OrgId, purpose: pushSubscriptionSecretPurpose(subscriptionId) },
          found.device.subscriptionEnc,
        ),
      ) as { endpoint: string; p256dh: string; auth: string };
      const payload = JSON.stringify({
        title: pushAlertTitle(job.kind, found.context.approval.flowName),
        href: approvalPath(found.context.org.slug, job.workspaceId, job.approvalId),
      });
      const record = (set: { lastDeliveredAt?: string; lastError: string | null }) =>
        withTenant(tenant, (tx) =>
          tx.update(pushSubscriptions).set(set).where(eq(pushSubscriptions.id, subscriptionId)),
        );
      try {
        await sendWebPush(
          {
            endpoint: opened.endpoint,
            keys: { p256dh: opened.p256dh, auth: opened.auth },
            payload,
            vapid,
            subject: vapidSubject(deps.consoleUrl),
            ttlSeconds: PUSH_LIMITS.ttlSeconds,
            now,
          },
          {
            ...(deps.fetch ? { fetch: deps.fetch } : {}),
            ...(deps.signal ? { signal: deps.signal } : {}),
          },
        );
      } catch (error) {
        if (!(error instanceof IntegrationHttpError)) throw error;
        if (error.code === 'not_found') {
          await withTenant(tenant, (tx) =>
            tx.delete(pushSubscriptions).where(eq(pushSubscriptions.id, subscriptionId)),
          );
          return 'removed' as const;
        }
        await record({ lastError: pushFailure(error) });
        deps.logger?.warn(
          { subscriptionId, code: error.code, status: error.status },
          'browser alert not delivered',
        );
        if (error.retryable) throw error;
        return 'refused' as const;
      }
      await record({ lastDeliveredAt: now.toISOString(), lastError: null });
      return 'delivered' as const;
    },
  );
}
