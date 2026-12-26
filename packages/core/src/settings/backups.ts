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
  type BackupsEmailJob,
  backupEmail,
  backupProblems,
  backupsEmailJobSchema,
  backupsWorking,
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

interface Told {
  failed: boolean;
  /** Since when, as people were told; null once the entry's payload was redacted. */
  since: string | null;
  seq: number;
}

/** The last thing recorded about `part`, or null when it never failed. */
async function lastTold(tx: Tx, workspaceId: WorkspaceId, part: BackupPart): Promise<Told | null> {
  const [last] = await tx
    .select({
      type: ledgerEntries.type,
      since: sql<string | null>`${ledgerEntries.payload} ->> 'since'`,
      seq: ledgerEntries.seq,
    })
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
  if (!last) return null;
  return { failed: last.type === 'backup.failed', since: last.since, seq: Number(last.seq) };
}

export type BackupCheckOutcome = 'unchanged' | 'failed' | 'recovered' | 'partly_recovered';

/**
 * Compares `status` with what the organisation's Owners and Admins were told. Something newly wrong
 * queues one email each about everything that is wrong now; the last problem solved queues one each
 * that says so. Solved means that a newer backup was made: turning nightly backups off, or
 * disconnecting the storage, ends a problem but is not news that backups work.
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
    const workspaceId = await primaryWorkspace(orgId);
    if (!workspaceId) return 'unchanged';
    const tenant = systemTenant(orgId, [workspaceId]);
    return withTenant(tenant, async (tx) => {
      // One check at a time, so two engines never both find the same news.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`backups:${orgId}`}))`);
      let failed = false;
      let recovered = false;
      let seq = 0;
      for (const part of BACKUP_PARTS) {
        const told = await lastTold(tx, workspaceId, part);
        const problem = problems.find((p) => p.part === part);
        // A problem that began later is a new one, even when nothing worked in between.
        const known = told?.failed && (told.since ?? problem?.since) === problem?.since;
        const news = known ? undefined : problem;
        const solved =
          told?.failed && backupsWorking(status, now, { [part]: told.since }).includes(part);
        if (!news && !solved) continue;
        if (news) failed = true;
        else recovered = true;
        const entry = await append(tx, tenant, {
          workspaceId,
          type: news ? 'backup.failed' : 'backup.recovered',
          actor: tenant.actor,
          subject: { kind: 'backup', id: part },
          summary: SUMMARIES[part][news ? 'failed' : 'recovered'],
          payload: news ? { kind: news.kind, since: news.since, reason: news.reason } : {},
        });
        seq = entry.seq;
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
      const working = backupsWorking(status, now);
      for (const { userId } of people) {
        await queue.send(tx, QUEUE_NAMES.backupsEmail, { orgId, userId, problems, working, seq });
      }
      return failed ? 'failed' : 'recovered';
    });
  });
}

async function primaryWorkspace(orgId: OrgId): Promise<WorkspaceId | null> {
  const [org] = await withTenant(systemTenant(orgId, []), (tx) =>
    tx
      .select({ primary: organisations.primaryWorkspaceId })
      .from(organisations)
      .where(eq(organisations.id, orgId)),
  );
  return org?.primary ?? null;
}

/** Whether an email that waited for the mail server would now say something that is no longer so. */
async function outOfDate(orgId: OrgId, job: BackupsEmailJob): Promise<boolean> {
  const workspaceId = await primaryWorkspace(orgId);
  if (!workspaceId) return true;
  return withTenant(systemTenant(orgId, [workspaceId]), async (tx) => {
    const told = {
      local: await lastTold(tx, workspaceId, 'local'),
      off_server: await lastTold(tx, workspaceId, 'off_server'),
    };
    if (job.problems.length === 0) {
      return Object.values(told).some((last) => last?.failed && last.seq > job.seq);
    }
    return job.problems.every(({ part, since }) => {
      const last = told[part];
      return !last?.failed || (last.since ?? since) !== since;
    });
  });
}

/**
 * The engine's `backups.email` job: one email to one person, who must still be an active Owner or
 * Admin and must not have been overtaken by newer news. An SMTP failure throws, so pg-boss retries it; the address never reaches a log.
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
  if (!person || (await outOfDate(orgId, job))) return 'skipped';
  return span('backups.email', { orgId }, async () => {
    try {
      await sendEmail(backupAlertEmail({ to: person.email, ...backupEmail(job, person.timeZone) }));
    } catch (error) {
      throw smtpFailure(error);
    }
    return 'delivered' as const;
  });
}
