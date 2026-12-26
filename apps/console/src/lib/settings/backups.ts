// What the Backups card on Settings > General says (ADR 0006 section 7).

import {
  BACKUP_COPY,
  type BackupPart,
  type BackupStatus,
  backupLastWorked,
  backupProblems,
} from '@weir/schemas';

export interface BackupRow {
  label: string;
  text: string;
  /** A command to run on the server, after the text. */
  command?: string;
  tone: 'success' | 'warning' | 'danger' | 'info';
  state: string;
}

export function backupRows(status: BackupStatus, timeZone: string, now: Date): BackupRow[] {
  const problems = backupProblems(status, now);
  const when = (okAt: number) => backupLastWorked(okAt, timeZone, now);
  /** The same inside a sentence: "today at 02:21", "on 23 December at 02:22". */
  const inSentence = (okAt: number) =>
    when(okAt).replace(/^(Today|Yesterday)|^/, (word) => (word ? word.toLowerCase() : 'on '));

  const rowOf = (part: BackupPart, label: string, state: BackupStatus['local']): BackupRow => {
    const { okAt } = state;
    const problem = problems.find((p) => p.part === part);
    if (problem) {
      return {
        label,
        text: okAt === null ? 'It has not worked yet' : `Last worked ${inSentence(okAt)}`,
        tone: 'danger',
        state: problem.kind === 'failed' ? 'Failed' : 'Missed',
      };
    }
    if (!status.nightly) {
      const last = okAt === null ? '' : `. The last backup: ${inSentence(okAt)}`;
      return {
        label,
        text: `Nightly backups are turned off on the server${last}`,
        tone: 'warning',
        state: 'Turned off',
      };
    }
    if (okAt === null) {
      return { label, text: 'The first backup is made tonight', tone: 'info', state: 'Waiting' };
    }
    return {
      label,
      text: when(okAt),
      tone: 'success',
      state: part === 'local' ? 'Saved' : 'Copied',
    };
  };

  const local = rowOf('local', 'On this server', status.local);
  const label = 'Off-server copy';
  if (!status.offServer) {
    return [
      local,
      {
        label,
        text: 'If this server is lost, its backups are lost too. On the server, run',
        command: BACKUP_COPY.connect,
        tone: 'warning',
        state: 'Not set up',
      },
    ];
  }
  const { storage } = status.offServer;
  const copy = rowOf('off_server', label, status.offServer);
  if (copy.tone === 'success') {
    copy.text += `, encrypted, ${storage.startsWith('bucket ') ? 'in' : 'on'} ${storage}`;
  }
  return [local, copy];
}
