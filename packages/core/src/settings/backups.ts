// Telling Owners and Admins about the backups of a self-hosted install (NFR-05, ADR 0006 section 7).
// `weirctl` makes the backups and writes how they went to a file (WEIR_BACKUP_STATUS_FILE). The
// console shows it on Settings > General and warns on every page while something is wrong. The
// engine's `backups.check` cron job sends one email when backups stop and one when they work again.
//
// What people were already told is the last `backup.failed` or `backup.recovered` entry of each part
// (this server, off-server copy) in the primary workspace's ledger chain, so a restart or a second
// check never tells them twice. The entry and the email jobs commit together.

import { readFile } from 'node:fs/promises';
import { backupAlertEmail, type SendEmail } from '@weir/auth/email';
import {
  isId,
  type JobQueue,
  jobQueue,
  type OrgId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  BACKUP_PARTS,
  type BackupPart,
  type BackupStatus,
  backupEmail,
  backupProblems,
  backupsEmailJobSchema,
  parseBackupStatus,
  QUEUE_NAMES,
} from '@weir/schemas';
import { createLogger, span } from '@weir/telemetry';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { smtpFailure } from '../alerts/deliver';

const { ledgerEntries, members, organisations, users } = schema;
const logger = createLogger({ serviceName: 'weir-core' }).child({ component: 'backups' });

/**
 * How the backups went, or null where `weirctl` does not make them: the variable is not set, or the
 * file is not there yet. A file that cannot be read is logged and never breaks a page.
 */
export async function readBackupStatus(
  path: string | undefined = process.env.WEIR_BACKUP_STATUS_FILE,
): Promise<BackupStatus | null> {
  if (!path?.trim()) return null;
  try {
    const status = parseBackupStatus(await readFile(path.trim(), 'utf8'));
    if (!status) logger.warn('the backup status file does not hold a backup status');
    return status;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code !== 'ENOENT') logger.warn({ code }, 'the backup status file cannot be read');
    return null;
  }
}

const systemTenant = (orgId: OrgId, workspaceIds: WorkspaceId[]): TenantCtx => ({
  orgId,
  workspaceIds,
  actor: { kind: 'system', id: 'backups.check', label: 'Backup check' },
});

const SUMMARIES: Record<BackupPart, { failed: string; recovered: string }> = {
  local: {
    failed: 'Backups on this server stopped working',
    recovered: 'Backups on this server work again',
  },
  off_server: {
    failed: 'Off-server copies of backups stopped working',
    recovered: 'Off-server copies of backups are no longer failing',
  },
};

/** Whether the last thing recorded about `part` is that it failed. */
async function toldFailed(tx: Tx, workspaceId: WorkspaceId, part: BackupPart): Promise<boolean> {
  const [last] = await tx
    .select({ type: ledgerEntries.type })
    .from(ledgerEntries)
    .where(
      and(
        eq(ledgerEntries.workspaceId, workspaceId),
        inArray(ledgerEntries.type, ['backup.failed', 'backup.recovered']),
        sql`${ledgerEntries.subject} ->> 'id' = ${part}`,
      ),
    )
    .orderBy(desc(ledgerEntries.seq))
    .limit(1);
  return last?.type === 'backup.failed';
}

export type BackupCheckOutcome = 'unchanged' | 'failed' | 'recovered' | 'partly_recovered';

/**
 * Compares `status` with what the organisation's Owners and Admins were told. Something newly wrong
 * queues one email each about everything that is wrong now; the last problem solved queues one each
 * that says so.
 */
export async function checkOrgBackups(
  orgId: string,
  status: BackupStatus,
  now: Date,
  deps: { queue?: JobQueue } = {},
): Promise<BackupCheckOutcome> {
  if (!isId('org', orgId)) return 'unchanged';
  const queue = deps.queue ?? jobQueue;
  const problems = backupProblems(status, now);
  return span('backups.check_org', { orgId }, async () => {
    const [org] = await withTenant(systemTenant(orgId, []), (tx) =>
      tx
        .select({ primary: organisations.primaryWorkspaceId })
        .from(organisations)
        .where(eq(organisations.id, orgId)),
    );
    const workspaceId = org?.primary;
    if (!workspaceId) return 'unchanged';
    const tenant = systemTenant(orgId, [workspaceId]);
    return withTenant(tenant, async (tx) => {
      // One check at a time, so two engines never both find the same news.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`backups:${orgId}`}))`);
      let failed = false;
      let recovered = false;
      for (const part of BACKUP_PARTS) {
        const problem = problems.find((p) => p.part === part);
        if ((await toldFailed(tx, workspaceId, part)) === Boolean(problem)) continue;
        if (problem) failed = true;
        else recovered = true;
        await append(tx, tenant, {
          workspaceId,
          type: problem ? 'backup.failed' : 'backup.recovered',
          actor: tenant.actor,
          subject: { kind: 'backup', id: part },
          summary: SUMMARIES[part][problem ? 'failed' : 'recovered'],
          payload: problem
            ? { kind: problem.kind, since: problem.since, reason: problem.reason }
            : {},
        });
      }
      if (!failed && !recovered) return 'unchanged';
      if (!failed && problems.length > 0) return 'partly_recovered';
      const people = await tx
        .select({ userId: members.userId })
        .from(members)
        .where(
          and(
            eq(members.orgId, orgId),
            eq(members.status, 'active'),
            inArray(members.role, ['owner', 'admin']),
          ),
        );
      for (const { userId } of people) {
        await queue.send(tx, QUEUE_NAMES.backupsEmail, {
          orgId,
          userId,
          problems,
          offServer: status.offServer !== null,
        });
      }
      return failed ? 'failed' : 'recovered';
    });
  });
}

/**
 * The engine's `backups.email` job: one email to one person, who must still be an active Owner or
 * Admin. An SMTP failure throws, so pg-boss retries it; the address never reaches a log.
 */
export async function deliverBackupEmail(
  data: unknown,
  sendEmail: SendEmail,
): Promise<'delivered' | 'skipped'> {
  const parsed = backupsEmailJobSchema.safeParse(data);
  if (!parsed.success) return 'skipped';
  const job = parsed.data;
  const orgId = job.orgId as OrgId;
  const [person] = await withTenant(systemTenant(orgId, []), (tx) =>
    tx
      .select({ email: users.email, timeZone: organisations.timeZone })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .innerJoin(organisations, eq(organisations.id, members.orgId))
      .where(
        and(
          eq(members.orgId, orgId),
          eq(members.userId, job.userId as UserId),
          eq(members.status, 'active'),
          inArray(members.role, ['owner', 'admin']),
        ),
      ),
  );
  if (!person) return 'skipped';
  return span('backups.email', { orgId }, async () => {
    try {
      await sendEmail(backupAlertEmail({ to: person.email, ...backupEmail(job, person.timeZone) }));
    } catch (error) {
      throw smtpFailure(error);
    }
    return 'delivered' as const;
  });
}
