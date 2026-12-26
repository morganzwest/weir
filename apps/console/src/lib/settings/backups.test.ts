import type { BackupStatus } from '@weir/schemas';
import { describe, expect, it } from 'vitest';
import { backupRows } from './backups';

const NOW = new Date('2026-12-26T10:00:00.000Z');
const at = (iso: string) => Math.floor(Date.parse(iso) / 1000);
const good = { okAt: at('2026-12-26T02:21:00Z'), failedAt: null, reason: null, since: null };
const failed = {
  okAt: at('2026-12-23T02:22:00Z'),
  failedAt: at('2026-12-24T02:22:00Z'),
  reason: 'the storage did not answer or refused the copy',
  since: null,
};
const BUCKET = 'bucket weir-backups at s3.example.com';
const rows = (over: Partial<BackupStatus>) =>
  backupRows(
    { format: 1, nightly: true, local: good, offServer: null, ...over },
    'Europe/London',
    NOW,
  );

describe('Settings > General, Backups (ADR 0006)', () => {
  it('says when both copies were made and where', () => {
    expect(rows({ offServer: { ...good, storage: BUCKET } })).toEqual([
      { label: 'On this server', text: 'Today at 02:21', tone: 'success', state: 'Saved' },
      {
        label: 'Off-server copy',
        text: `Today at 02:21, encrypted, in ${BUCKET}`,
        tone: 'success',
        state: 'Copied',
      },
    ]);
    const [, sftp] = rows({ offServer: { ...good, storage: 'nas.example.com over SFTP' } });
    expect(sftp?.text).toBe('Today at 02:21, encrypted, on nas.example.com over SFTP');
  });

  it('warns while no storage is connected and gives the command', () => {
    expect(rows({})[1]).toEqual({
      label: 'Off-server copy',
      text: 'If this server is lost, its backups are lost too. On the server, run',
      command: 'sudo weirctl backup connect',
      tone: 'warning',
      state: 'Not set up',
    });
  });

  it('says when a failed or missed backup last worked', () => {
    expect(rows({ offServer: { ...failed, storage: BUCKET } })[1]).toMatchObject({
      text: 'Last worked on 23 December at 02:22',
      tone: 'danger',
      state: 'Failed',
    });
    expect(rows({ local: { ...good, failedAt: at('2026-12-26T09:00:00Z') } })[0]?.text).toBe(
      'Last worked today at 02:21',
    );
    expect(rows({ local: { ...failed, okAt: null } })[0]?.text).toBe('It has not worked yet');
    expect(rows({ local: { ...good, okAt: at('2026-12-23T02:22:00Z') } })[0]).toMatchObject({
      text: 'Last worked on 23 December at 02:22',
      state: 'Missed',
    });
  });

  it('waits for the first night, and says when nightly backups are turned off', () => {
    const first = { ...good, okAt: null, since: at('2026-12-26T09:00:00Z') };
    expect(rows({ local: first })[0]).toMatchObject({
      text: 'The first backup is made tonight',
      tone: 'info',
      state: 'Waiting',
    });
    expect(rows({ nightly: false })[0]).toMatchObject({
      text: 'Nightly backups are turned off on the server. The last backup: today at 02:21',
      tone: 'warning',
      state: 'Turned off',
    });
    expect(rows({ nightly: false, local: first })[0]?.text).toBe(
      'Nightly backups are turned off on the server',
    );
  });
});
