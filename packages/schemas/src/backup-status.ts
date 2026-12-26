// Backups of a self-hosted install (NFR-05, ADR 0006 section 7). `weirctl` makes them on the server,
// outside Weir, and writes how they went to a small file without secrets. The console and the engine
// read it through this module: what the file may hold, when backups count as not working, and the
// words for that in the console and in the email.

import { z } from 'zod';
import { dayInZone } from './alerts';
import { typeIdString } from './event';

/**
 * Older than this and a nightly backup was missed. `weirctl` uses 26 hours for both, but knows when a
 * run is still going. Here an off-server copy gets the 8 hours a run may take on top.
 */
const MAX_HOURS = { local: 26, off_server: 34 } as const;

/** Cron of `backups.check`: every 15 minutes, in UTC. */
export const BACKUPS_CHECK_CRON = '*/15 * * * *';

// The highest time a Date can hold, so a damaged file is refused instead of breaking a page.
const seconds = z.number().int().nonnegative().max(8_640_000_000_000).nullable();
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
  /** The parts that do work, so the email can say so. */
  working: z.array(z.enum(BACKUP_PARTS)).max(BACKUP_PARTS.length),
  /** The ledger entry this email is about: a newer one can make it out of date. */
  seq: z.number().int().positive(),
});
export type BackupsEmailJob = z.infer<typeof backupsEmailJobSchema>;

const isoOf = (epochSeconds: number) => new Date(epochSeconds * 1000).toISOString();

const partsOf = (status: BackupStatus) => [
  { part: 'local' as const, state: status.local },
  ...(status.offServer ? [{ part: 'off_server' as const, state: status.offServer }] : []),
];

/** What is wrong with the backups at `now`. Nothing wrong does not mean that they work. */
export function backupProblems(status: BackupStatus, now: Date): BackupProblem[] {
  return partsOf(status).flatMap(({ part, state }): BackupProblem[] => {
    if (state.failedAt !== null) {
      return [{ part, kind: 'failed', since: isoOf(state.failedAt), reason: state.reason }];
    }
    const from = Math.max(state.okAt ?? 0, state.since ?? 0);
    const late = now.getTime() - from * 1000 >= MAX_HOURS[part] * 3_600_000;
    if (!status.nightly || from === 0 || !late) return [];
    return [{ part, kind: 'missing', since: isoOf(from), reason: null }];
  });
}

/**
 * The parts that work: made every night, without a problem, and made at least once, after `since`
 * when it is given. A part that was turned off or disconnected has no problem and does not work.
 */
export function backupsWorking(
  status: BackupStatus,
  now: Date,
  since: Partial<Record<BackupPart, string | null>> = {},
): BackupPart[] {
  if (!status.nightly) return [];
  const problems = backupProblems(status, now);
  return partsOf(status)
    .filter(({ part, state }) => {
      if (state.okAt === null || problems.some((p) => p.part === part)) return false;
      const after = since[part];
      return !after || state.okAt * 1000 > Date.parse(after);
    })
    .map(({ part }) => part);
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
  // By calendar day: a day on which the clocks change is not 24 hours long.
  const today = Date.parse(`${dayInZone(now, timeZone)}T00:00:00Z`);
  if (Date.parse(`${dayInZone(date, timeZone)}T00:00:00Z`) === today - 86_400_000) {
    return `Yesterday at ${time}`;
  }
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
  { problems, working }: Pick<BackupsEmailJob, 'problems' | 'working'>,
  timeZone: string,
): { subject: string; paragraphs: string[]; command: string | null } {
  if (problems.length === 0) {
    return {
      subject: 'Weir backups are working again',
      paragraphs: ['The backups of your Weir are working again. You do not need to do anything.'],
      command: null,
    };
  }
  let works = '';
  if (working.includes('local')) works = 'Backups on the server itself still work. ';
  else if (working.includes('off_server')) works = 'The off-server copy still works. ';
  return {
    subject: 'Weir backups are not working',
    paragraphs: [
      ...problems.map((p) => backupProblemText(p, timeZone, 'of your Weir')),
      `${works}To find out more, run this on the server:`,
    ],
    command: BACKUP_COPY.doctor,
  };
}
