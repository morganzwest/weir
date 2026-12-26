import { describe, expect, it } from 'vitest';
import {
  backupEmail,
  backupLastWorked,
  backupProblems,
  backupProblemText,
  backupsWorking,
  parseBackupStatus,
} from './backup-status';

const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const NOW = new Date('2026-12-26T10:00:00.000Z');
const LONDON = 'Europe/London';
const STORAGE_REASON = 'the storage did not answer or refused the copy';

const good = { okAt: at('2026-12-26T02:21:00Z'), failedAt: null, reason: null, since: null };
const failed = {
  okAt: at('2026-12-23T02:22:00Z'),
  failedAt: at('2026-12-24T02:22:00Z'),
  reason: STORAGE_REASON,
  since: at('2026-12-01T10:00:00Z'),
};
const file = (over: Record<string, unknown> = {}) => ({
  format: 1,
  nightly: true,
  local: good,
  offServer: null,
  ...over,
});
const status = (over: Record<string, unknown> = {}) => {
  const parsed = parseBackupStatus(JSON.stringify(file(over)));
  if (!parsed) throw new Error('not a status');
  return parsed;
};

describe('parseBackupStatus', () => {
  it('reads what weirctl writes and refuses anything else', () => {
    expect(parseBackupStatus(JSON.stringify(file()))).toEqual(file());
    expect(parseBackupStatus('')).toBeNull();
    expect(parseBackupStatus('{"format":1')).toBeNull();
    expect(parseBackupStatus(JSON.stringify(file({ format: 2 })))).toBeNull();
    expect(parseBackupStatus(JSON.stringify(file({ local: { okAt: 'yesterday' } })))).toBeNull();
    // Beyond what a Date can hold: refused here instead of throwing in a page.
    const absurd = { ...good, failedAt: 9e12 };
    expect(parseBackupStatus(JSON.stringify(file({ local: absurd })))).toBeNull();
  });
});

describe('backupProblems', () => {
  it('finds nothing wrong with fresh backups or storage that was never connected', () => {
    expect(backupProblems(status(), NOW)).toEqual([]);
    expect(backupProblems(status({ offServer: { ...good, storage: 's' } }), NOW)).toEqual([]);
  });

  it('reports a failure with the day it began and why', () => {
    const [problem] = backupProblems(status({ offServer: { ...failed, storage: 's' } }), NOW);
    expect(problem).toEqual({
      part: 'off_server',
      kind: 'failed',
      since: '2026-12-24T02:22:00.000Z',
      reason: STORAGE_REASON,
    });
  });

  it('reports backups that stopped, after 26 hours', () => {
    const okAt = at('2026-12-25T08:00:00Z');
    const stopped = status({ local: { ...good, okAt } });
    expect(backupProblems(stopped, new Date('2026-12-26T09:59:00Z'))).toEqual([]);
    expect(backupProblems(stopped, NOW)).toEqual([
      { part: 'local', kind: 'missing', since: '2026-12-25T08:00:00.000Z', reason: null },
    ]);
  });

  it('gives a new install, or storage just connected, its first night', () => {
    const local = { ...good, okAt: null, since: at('2026-12-25T20:00:00Z') };
    expect(backupProblems(status({ local }), NOW)).toEqual([]);
    expect(backupProblems(status({ local }), new Date('2026-12-26T22:00:00Z'))).toHaveLength(1);
    // An off-server run may take 8 hours, so it is not missed while it may still be going.
    const copied = { ...good, okAt: at('2026-12-25T02:30:00Z'), storage: 's' };
    const early = new Date('2026-12-26T12:00:00Z');
    expect(backupProblems(status({ offServer: copied }), early)).toEqual([]);
    expect(backupProblems(status({ offServer: copied }), new Date('2026-12-26T12:31:00Z'))).toEqual(
      [expect.objectContaining({ part: 'off_server', kind: 'missing' })],
    );
    const offServer = { ...good, okAt: at('2026-12-20T02:00:00Z'), since: local.since };
    expect(backupProblems(status({ offServer: { ...offServer, storage: 's' } }), NOW)).toEqual([]);
  });

  it('does not miss nightly backups that somebody turned off, but still reports a failure', () => {
    const old = { ...good, okAt: at('2026-12-01T02:00:00Z') };
    expect(backupProblems(status({ nightly: false, local: old }), NOW)).toEqual([]);
    expect(backupProblems(status({ nightly: false, local: failed }), NOW)).toHaveLength(1);
  });
});

describe('backupsWorking', () => {
  const copy = { ...good, storage: 's' };
  it('counts only parts that were made, and are still being made', () => {
    expect(backupsWorking(status({ offServer: copy }), NOW)).toEqual(['local', 'off_server']);
    expect(backupsWorking(status(), NOW)).toEqual(['local']);
    expect(backupsWorking(status({ offServer: { ...failed, storage: 's' } }), NOW)).toEqual([
      'local',
    ]);
    const never = { ...good, okAt: null, since: at('2026-12-26T09:00:00Z') };
    expect(backupsWorking(status({ local: never }), NOW)).toEqual([]);
    expect(backupsWorking(status({ nightly: false, offServer: copy }), NOW)).toEqual([]);
  });

  it('wants a backup newer than the problem', () => {
    const since = (local: string) => backupsWorking(status(), NOW, { local });
    expect(since('2026-12-24T02:22:00.000Z')).toEqual(['local']);
    expect(since('2026-12-26T02:21:00.000Z')).toEqual([]);
  });
});

describe('backup wording', () => {
  const problems = (over: Record<string, unknown>) => backupProblems(status(over), NOW);

  it('names the part, the day in the organisation’s time zone and the reason', () => {
    const [copy] = problems({ offServer: { ...failed, storage: 's' } });
    if (!copy) throw new Error('no problem');
    expect(backupProblemText(copy, LONDON)).toBe(
      'The off-server copy has failed since 24 December: the storage did not answer or refused the copy.',
    );
    expect(backupProblemText(copy, 'America/Los_Angeles')).toContain('since 23 December');
    const [local] = problems({ local: { ...failed, reason: null } });
    if (!local) throw new Error('no problem');
    expect(backupProblemText(local, LONDON)).toBe(
      'The backup on this server has failed since 24 December.',
    );
    const [missing] = problems({ local: { ...good, okAt: at('2026-12-23T02:21:00Z') } });
    if (!missing) throw new Error('no problem');
    expect(backupProblemText(missing, LONDON)).toBe(
      'No backup has been made on this server since 23 December.',
    );
  });

  it('says when a backup last worked', () => {
    expect(backupLastWorked(at('2026-12-26T02:21:00Z'), LONDON, NOW)).toBe('Today at 02:21');
    expect(backupLastWorked(at('2026-12-25T02:21:00Z'), LONDON, NOW)).toBe('Yesterday at 02:21');
    expect(backupLastWorked(at('2026-12-23T02:22:00Z'), LONDON, NOW)).toBe('23 December at 02:22');
    expect(backupLastWorked(at('2025-12-23T02:22:00Z'), LONDON, NOW)).toBe(
      '23 December 2025 at 02:22',
    );
    // The clocks went forward on 29 March 2026, a day of 23 hours.
    const night = new Date('2026-03-29T23:30:00Z'); // 00:30 on 30 March in London
    expect(backupLastWorked(at('2026-03-28T02:21:00Z'), LONDON, night)).toBe('28 March at 02:21');
    expect(backupLastWorked(at('2026-03-29T02:21:00Z'), LONDON, night)).toBe('Yesterday at 03:21');
  });

  it('writes the approved email, and says which copy still works', () => {
    const email = (list: ReturnType<typeof problems>, working: ('local' | 'off_server')[] = []) =>
      backupEmail({ problems: list, working }, LONDON);
    expect(email(problems({ offServer: { ...failed, storage: 's' } }), ['local'])).toEqual({
      subject: 'Weir backups are not working',
      paragraphs: [
        'The off-server copy of your Weir has failed since 24 December: the storage did not answer or refused the copy.',
        'Backups on the server itself still work. To find out more, run this on the server:',
      ],
      command: 'sudo weirctl doctor',
    });
    const local = problems({ local: failed, offServer: { ...good, storage: 's' } });
    expect(email(local, ['off_server']).paragraphs[1]).toMatch(
      /^The off-server copy still works\. /,
    );
    expect(email(problems({ local: failed })).paragraphs[1]).toBe(
      'To find out more, run this on the server:',
    );
    const both = problems({ local: failed, offServer: { ...failed, storage: 's' } });
    expect(email(both).paragraphs).toHaveLength(3);
    expect(email([])).toEqual({
      subject: 'Weir backups are working again',
      paragraphs: ['The backups of your Weir are working again. You do not need to do anything.'],
      command: null,
    });
  });
});
