// The setup guide against the real migrations and roles (R4, D-210): progress from real state, the
// member's own choices (skip, hide, welcome) isolated per member and tenant, and the sample kit
// loader (idempotent, scoped to the person's workspace, nothing written to another tenant).

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { Forbidden, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { count, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signUpOwner } from '../identity/sign-up';
import { getSetupProgress, loadSampleKit, type SetupReader, updateSetupGuide } from './setup';

const FIXTURES = join(import.meta.dirname, '..', '..', '..', 'knowledge', 'fixtures');
const readKnowledgeFile = (path: string) => new Uint8Array(readFileSync(join(FIXTURES, path)));
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const queue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

let pg: TestPostgres;
let counter = 0;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

async function owner(role = 'owner'): Promise<SetupReader> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Sam Example',
      email: `owner${counter}@setup.example`,
      password: 'correct horse battery staple',
      organisationName: `Setup ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Sam Example' },
  };
  return { tenant, workspace: { id: created.workspaceId }, role };
}

const states = async (reader: SetupReader) =>
  Object.fromEntries((await getSetupProgress(reader)).steps.map((s) => [s.key, s.state]));

describe('setup guide', () => {
  it('starts empty for a new organisation, with the welcome not yet answered', async () => {
    const reader = await owner();
    const progress = await getSetupProgress(reader);
    expect(progress).toMatchObject({
      done: 0,
      total: 8,
      complete: false,
      next: 'provider',
      welcomeSeen: false,
      guideHidden: false,
    });
  });

  it('stores skip, unskip, hide, show and welcome per member, not across tenants', async () => {
    const a = await owner();
    const b = await owner();
    await updateSetupGuide(a, { kind: 'welcome_seen' });
    await updateSetupGuide(a, { kind: 'skip', step: 'knowledge' });
    await updateSetupGuide(a, { kind: 'skip', step: 'team' });
    await updateSetupGuide(a, { kind: 'unskip', step: 'team' });
    await updateSetupGuide(a, { kind: 'hide_guide' });
    const progress = await getSetupProgress(a);
    expect(progress).toMatchObject({ welcomeSeen: true, guideHidden: true, next: 'provider' });
    expect((await states(a)).knowledge).toBe('skipped');
    expect((await states(a)).team).toBe('ready');
    await updateSetupGuide(a, { kind: 'show_guide' });
    expect((await getSetupProgress(a)).guideHidden).toBe(false);
    // The other tenant's owner is untouched.
    expect(await getSetupProgress(b)).toMatchObject({ welcomeSeen: false, guideHidden: false });
    expect((await states(b)).knowledge).toBe('ready');
  });

  it('needs a signed-in person', async () => {
    const reader = await owner();
    const { userId: _, ...machine } = reader.tenant;
    await expect(
      updateSetupGuide({ ...reader, tenant: machine }, { kind: 'hide_guide' }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  it('loads the sample kit once, into the workspace only, and the steps it covers count as done', async () => {
    const reader = await owner();
    const other = await owner();
    const first = await loadSampleKit(reader, { vault, readKnowledgeFile, queue });
    expect(first.contracts).toBeGreaterThan(0);
    expect(first.agents).toBeGreaterThan(0);
    expect(first.flows).toBeGreaterThan(0);
    expect(first.knowledge).toBeGreaterThan(0);
    expect(first.created).toBeGreaterThan(0);

    const again = await loadSampleKit(reader, { vault, readKnowledgeFile, queue });
    expect(again).toEqual({ ...first, created: 0 });

    const after = await states(reader);
    expect(after).toMatchObject({ contract: 'done', agent: 'done', flow: 'done' });
    // Knowledge is queued for indexing (the engine indexes it), and no model key was added.
    expect(after.provider).toBe('ready');

    // Nothing was written to the other tenant.
    const visible = await withTenant(other.tenant, (tx) =>
      tx.select({ n: count() }).from(schema.contracts),
    );
    expect(visible[0]?.n).toBe(0);
    const own = await withTenant(reader.tenant, (tx) =>
      tx
        .select({ n: count() })
        .from(schema.contracts)
        .where(eq(schema.contracts.workspaceId, reader.workspace.id)),
    );
    expect(own[0]?.n).toBe(first.contracts);
  });

  it('refuses the sample kit to a member who may not create its parts', async () => {
    const reader = await owner('builder');
    await expect(loadSampleKit(reader, { vault, readKnowledgeFile, queue })).rejects.toBeInstanceOf(
      Forbidden,
    );
  });
});
