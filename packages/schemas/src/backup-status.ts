// Backups of a self-hosted install (NFR-05, ADR 0006 section 7). `weirctl` makes them on the server,
// outside Weir, and writes how they went to a small file without secrets. The console and the engine
// read it through this module: what the file may hold, when backups count as not working, and the
// words for that in the console and in the email.

import { z } from 'zod';
import { typeIdString } from './event';

/** Older than this and a nightly backup was missed. `weirctl` uses the same limit. */
export const BACKUP_MAX_HOURS = 26;

/** Cron of `backups.check`: every 15 minutes, in UTC. */
export const BACKUPS_CHECK_CRON = '*/15 * * * *';

const seconds = z.number().int().nonnegative().nullable();
const partShape = {
  /** When it last worked, in seconds since 1970, like every time in the file. */
  okAt: seconds,
  /** When it began to fail; null while it works. */
  failedAt: seconds,
  reason: z.string().max(200).nullable(),
  /** Backups are expected from here on: since the install, or since the storage was connected. */
  since: seconds,
};

const backupStatusSchema = z.object({
  format: z.literal(1),
  /** False once somebody turned the nightly backups off on the server. */
  nightly: z.boolean(),
  local: z.object(partShape),
  /** Null until storage is connected. */
  offServer: z.object({ ...partShape, storage: z.string().max(400) }).nullable(),
});
export type BackupStatus = z.infer<typeof backupStatusSchema>;

/** The status in the text of the file, or null when it is not one. */
export function parseBackupStatus(text: string): BackupStatus | null {
  try {
    return backupStatusSchema.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

export const BACKUP_PARTS = ['local', 'off_server'] as const;
export type BackupPart = (typeof BACKUP_PARTS)[number];

const backupProblemSchema = z.strictObject({
  part: z.enum(BACKUP_PARTS),
  /** `failed`: the last attempt went wrong. `missing`: there was no attempt for too long. */
  kind: z.enum(['failed', 'missing']),
  since: z.iso.datetime(),
  reason: z.string().max(200).nullable(),
});
export type BackupProblem = z.infer<typeof backupProblemSchema>;

/** `backups.check` payload: none. */
export const backupsCheckJobSchema = z.strictObject({});

/** `backups.email` payload: one person to tell, and what is wrong now (nothing: it works again). */
export const backupsEmailJobSchema = z.strictObject({
  orgId: typeIdString('org'),
  userId: typeIdString('usr'),
  problems: z.array(backupProblemSchema).max(BACKUP_PARTS.length),
  /** Whether storage is connected, so the email can say which copy still works. */
  offServer: z.boolean(),
});
export type BackupsEmailJob = z.infer<typeof backupsEmailJobSchema>;

const isoOf = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString();

/** What is wrong with the backups at `now`; empty while they work. */
export function backupProblems(status: BackupStatus, now: Date): BackupProblem[] {
  const parts = [
    { part: 'local' as const, state: status.local },
    ...(status.offServer ? [{ part: 'off_server' as const, state: status.offServer }] : []),
  ];
  return parts.flatMap(({ part, state }): BackupProblem[] => {
    if (state.failedAt !== null) {
      return [{ part, kind: 'failed', since: isoOf(state.failedAt), reason: state.reason }];
    }
    const from = Math.max(state.okAt ?? 0, state.since ?? 0);
    const late = now.getTime() - from * 1000 >= BACKUP_MAX_HOURS * 3_600_000;
    if (!status.nightly || from === 0 || !late) return [];
    return [{ part, kind: 'missing', since: isoOf(from), reason: null }];
  });
}

function day(date: Date, timeZone: string, now?: Date): string {
  const year = (d: Date) =>
    new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric' }).format(d);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    day: 'numeric',
    month: 'long',
    ...(now && year(now) !== year(date) ? { year: 'numeric' } : {}),
  }).format(date);
}

/** "Today at 02:21", "Yesterday at 02:21" or "23 December at 02:22". */
export function backupLastWorked(epochSeconds: number, timeZone: string, now: Date): string {
  const date = new Date(epochSeconds * 1000);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date);
  const on = day(date, timeZone, now);
  if (on === day(now, timeZone, now)) return `Today at ${time}`;
  if (on === day(new Date(now.getTime() - 86_400_000), timeZone, now))
    return `Yesterday at ${time}`;
  return `${on} at ${time}`;
}

/** One sentence for the console, or with `of` ("of your Weir") for the email. */
export function backupProblemText(problem: BackupProblem, timeZone: string, of = ''): string {
  const since = day(new Date(problem.since), timeZone);
  const where = of || 'on this server';
  if (problem.kind === 'missing') {
    return problem.part === 'local'
      ? `No backup has been made ${where} since ${since}.`
      : `No off-server copy has been made ${of ? `${of} ` : ''}since ${since}.`;
  }
  const what =
    problem.part === 'local' ? `The backup ${where}` : `The off-server copy${of && ` ${of}`}`;
  return `${what} has failed since ${since}${problem.reason ? `: ${problem.reason}` : ''}.`;
}

export const BACKUP_COPY = {
  title: 'Backups',
  notWorking: 'Backups are not working',
  doctor: 'sudo weirctl doctor',
  connect: 'sudo weirctl backup connect',
} as const;

/** The email to Owners and Admins: backups stopped, or with no problems left, they work again. */
export function backupEmail(
  { problems, offServer }: Pick<BackupsEmailJob, 'problems' | 'offServer'>,
  timeZone: string,
): { subject: string; paragraphs: string[]; command: string | null } {
  if (problems.length === 0) {
    return {
      subject: 'Weir backups are working again',
      paragraphs: ['The backups of your Weir are working again. You do not need to do anything.'],
      command: null,
    };
  }
  const broken = new Set(problems.map((p) => p.part));
  let works = '';
  if (!broken.has('local')) works = 'Backups on the server itself still work. ';
  else if (!broken.has('off_server') && offServer) works = 'The off-server copy still works. ';
  return {
    subject: 'Weir backups are not working',
    paragraphs: [
      ...problems.map((p) => backupProblemText(p, timeZone, 'of your Weir')),
      `${works}To find out more, run this on the server:`,
    ],
    command: BACKUP_COPY.doctor,
  };
}
