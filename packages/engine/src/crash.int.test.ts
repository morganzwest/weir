// BUILD_PLAN T2.4 Accept: kill a worker mid-run, restart it, and the run completes with no step
// executed twice. Real pg-boss workers in a child process (src/test/crash-worker.ts) against the
// real Postgres image; the process is killed with SIGKILL while step b executes. The interrupted
// attempt of b runs again on restart with the same idempotency key (it never checkpointed, so a
// connector that honours the key applies it once); steps that checkpointed never run again.

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDatabase, configureDatabase, jobQueue, runMigrations } from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { linearFlow, makeTenant, publishFlow, runOf, stepsOf, TRIGGER_EVENT } from './test/harness';

const packageDir = fileURLToPath(new URL('..', import.meta.url));
let pg: TestPostgres;
let dir: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  dir = mkdtempSync(join(tmpdir(), 'weir-crash-'));
});

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL');
  await closeDatabase();
  await pg?.stop();
  rmSync(dir, { recursive: true, force: true });
});

function lines(file: string): string[] {
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 90_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function startWorker(file: string, crashAt?: string): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/test/crash-worker.ts'], {
    cwd: packageDir,
    env: {
      ...process.env,
      APP_URL: pg.appUrl,
      OWNER_URL: pg.ownerUrl,
      EXECUTIONS_FILE: file,
      ...(crashAt ? { CRASH_AT: crashAt } : {}),
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  children.push(child);
  return child;
}

it('completes a run after its worker is killed mid-step, executing no checkpointed step twice', async () => {
  const t = await makeTenant();
  await publishFlow(t, linearFlow([{ id: 'a' }, { id: 'b' }, { id: 'c' }]));
  const file = join(dir, 'executions.log');

  const first = startWorker(file, 'b');
  await until(() => lines(file).includes('ready'), 'the first worker');
  const result = await publish(
    t.ctx,
    {
      workspaceId: t.ws,
      name: TRIGGER_EVENT,
      data: { reservationId: 'AA-26001' },
      source: { kind: 'human', id: t.userId, label: 'Sam Tester' },
      principal: { kind: 'session', userId: t.userId },
    },
    { clock: { now: () => new Date() }, router: createFlowRouter({ queue: jobQueue }) },
  );
  const runId = result.routed.runIds[0] as Parameters<typeof runOf>[1];
  expect(runId).toBeDefined();

  await until(() => lines(file).includes('hang b'), 'step b to start');
  const exited = new Promise((resolve) => first.once('exit', resolve));
  first.kill('SIGKILL');
  await exited;
  expect((await runOf(t, runId)).status).toBe('running');

  startWorker(file);
  await until(async () => (await runOf(t, runId)).status === 'completed', 'the run to complete');

  const executions = lines(file).filter((l) => l !== 'ready' && !l.startsWith('hang'));
  expect(executions).toEqual([
    `a 1 ${runId}:a:1`,
    `b 1 ${runId}:b:1`,
    `b 1 ${runId}:b:1`,
    `c 1 ${runId}:c:1`,
  ]);
  const stepRows = await stepsOf(t, runId);
  expect(stepRows.map((s) => [s.nodeId, s.status, s.attempt])).toEqual([
    ['a', 'completed', 1],
    ['b', 'completed', 1],
    ['c', 'completed', 1],
  ]);
}, 180_000);
