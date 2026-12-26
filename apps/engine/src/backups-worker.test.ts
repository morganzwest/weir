import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QUEUE_NAMES } from '@weir/schemas';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type BackupsWorkerDeps, registerBackupsWorker } from './backups-worker';

const ORG = 'org_01h455vb4pex5vsknk084sn02q';
const clock = { now: () => new Date('2026-12-26T10:00:00.000Z') };
const STATUS = {
  format: 1,
  nightly: true,
  local: { okAt: 1_766_000_000, failedAt: null, reason: null, since: null },
  offServer: null,
};

type Handler = (jobs: { id: string; data: unknown }[]) => Promise<void>;

async function start(deps: Partial<BackupsWorkerDeps>) {
  const handlers = new Map<string, Handler>();
  const boss = {
    schedule: vi.fn().mockResolvedValue(undefined),
    work: vi.fn(async (queue: string, _options: unknown, fn: Handler) => {
      handlers.set(queue, fn);
      return 'worker';
    }),
  };
  await registerBackupsWorker(boss as never, {
    clock,
    env: {},
    targets: async () => [{ orgId: ORG }],
    ...deps,
  });
  const run = (queue: string, data: unknown = {}) => handlers.get(queue)?.([{ id: 'j1', data }]);
  return { boss, run };
}

describe('backup workers (ADR 0006)', () => {
  let folder: string;
  let file: string;
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), 'weir-backups-'));
    file = join(folder, 'backups.json');
    writeFileSync(file, JSON.stringify(STATUS));
  });
  afterAll(() => rmSync(folder, { recursive: true }));

  it('checks the status file every 15 minutes for each organisation', async () => {
    const check = vi.fn().mockResolvedValue('failed');
    const env = { WEIR_BACKUP_STATUS_FILE: file };
    const { boss, run } = await start({ env, check, email: vi.fn() });
    expect(boss.schedule).toHaveBeenCalledWith(
      QUEUE_NAMES.backupsCheck,
      '*/15 * * * *',
      {},
      { tz: 'UTC' },
    );
    await run(QUEUE_NAMES.backupsCheck);
    expect(check).toHaveBeenCalledWith(ORG, STATUS, clock.now());
  });

  it('checks nothing without a status file, or without email to tell anyone', async () => {
    const check = vi.fn();
    const missing = { WEIR_BACKUP_STATUS_FILE: join(folder, 'none.json') };
    for (const deps of [
      { env: {}, email: vi.fn() },
      { env: missing, email: vi.fn() },
      { env: { WEIR_BACKUP_STATUS_FILE: file } },
    ]) {
      const { run } = await start({ ...deps, check });
      await run(QUEUE_NAMES.backupsCheck);
    }
    expect(check).not.toHaveBeenCalled();
  });

  it('sends each email and lets a failure throw so pg-boss retries it', async () => {
    const email = vi
      .fn()
      .mockResolvedValueOnce('delivered')
      .mockRejectedValueOnce(new Error('SMTP down'));
    const { run } = await start({ email });
    await run(QUEUE_NAMES.backupsEmail, { orgId: ORG });
    expect(email).toHaveBeenCalledWith({ orgId: ORG });
    await expect(run(QUEUE_NAMES.backupsEmail)).rejects.toThrow('SMTP down');
  });
});
