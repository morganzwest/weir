// Settings services and the usage roll-up against the real migrations, roles and RLS (T7.9, SPEC
// FR-04, FR-120, D-09, D-42, D-159): General with `org.updated` in the primary chain and a stale
// form, workspace create with copied policies, rename, archive (typed name, never the primary,
// gateway and console closed) and restore, the plan request, the export request with its 24 hour
// limit, roles, and the usage counters with test traffic excluded, idempotent re-runs and another
// organisation never counted.

import {
  closeDatabase,
  configureDatabase,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { publish } from '@weir/gateway';
import { Conflict, Forbidden, signUpSchema, ValidationFailed } from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { listOrganisationWorkspaces } from '../identity/switcher';
import { resolveWorkspaceAccess } from '../identity/tenancy';
import { recordInvoice } from './invoices';
import { listOpsRequests } from './ops-requests';
import {
  archiveWorkspace,
  createWorkspace,
  getBilling,
  getOrgExportStatus,
  getOrgGeneral,
  listWorkspaceCards,
  renameWorkspace,
  requestOrgExport,
  requestPlanChange,
  restoreWorkspace,
  type SettingsActor,
  updateOrgGeneral,
} from './settings';
import { currentUsagePeriod, rollupOrgUsage, usageRollupTargets } from './usage';

const { ledgerEntries, policies, usageCounters } = schema;
const clock = createFakeClock('2026-12-06T10:00:00.000Z');

async function signUp(organisationName: string, email: string): Promise<SignUpCreated> {
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner', workspaceId?: WorkspaceId): SettingsActor {
  const ws = workspaceId ?? created.workspaceId;
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [ws],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  return { tenant, workspace: { id: ws }, role, user: { id: created.userId, name: 'Morgan West' } };
}

async function ledgerOf(created: SignUpCreated, workspaceId: WorkspaceId, type: string) {
  return withTenant(
    {
      orgId: created.orgId,
      workspaceIds: [workspaceId],
      actor: { kind: 'system', id: 't', label: 't' },
    },
    (tx) =>
      tx
        .select()
        .from(ledgerEntries)
        .where(and(eq(ledgerEntries.workspaceId, workspaceId), eq(ledgerEntries.type, type)))
        .orderBy(desc(ledgerEntries.seq)),
  );
}

async function send(actor: SettingsActor, workspaceId: WorkspaceId, test = false) {
  return publish(
    { ...actor.tenant, workspaceIds: [workspaceId] },
    {
      workspaceId,
      name: 'pms.booking.created',
      data: { ref: 'B-1' },
      source: { kind: 'human', id: actor.user.id, label: 'Morgan West' },
      principal: { kind: 'session', userId: actor.user.id as UserId },
      test,
    },
    { clock },
  );
}

describe('settings services', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let other: SignUpCreated;
  let owner: SettingsActor;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels', 'settings1@nqg.example');
    other = await signUp('Bravo Stays', 'settings2@nqg.example');
    owner = actorOf(acme);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('saves the name and time zone with org.updated in the primary chain', async () => {
    const before = await getOrgGeneral(owner);
    expect(before).toMatchObject({
      name: 'Acme Hotels',
      region: 'uk',
      timeZone: 'Europe/London',
      currency: 'GBP',
      plan: 'trial',
    });
    const result = await updateOrgGeneral(owner, {
      name: '  Acme   Hotels Group ',
      timeZone: 'Europe/Copenhagen',
      expectedUpdatedAt: before.updatedAt,
    });
    expect(result.changed).toEqual(['name', 'timeZone']);
    expect(result.general).toMatchObject({
      name: 'Acme Hotels Group',
      timeZone: 'Europe/Copenhagen',
    });
    const [entry] = await ledgerOf(acme, acme.workspaceId, 'org.updated');
    expect(entry?.summary).toBe('Organisation settings changed: name, time zone');
    expect(entry?.payload).toEqual({
      changes: {
        name: { before: 'Acme Hotels', after: 'Acme Hotels Group' },
        timeZone: { before: 'Europe/London', after: 'Europe/Copenhagen' },
      },
    });
    // The form loaded before the save is stale.
    await expect(
      updateOrgGeneral(owner, {
        name: 'Other',
        timeZone: 'UTC',
        expectedUpdatedAt: before.updatedAt,
      }),
    ).rejects.toBeInstanceOf(Conflict);
    // Unchanged writes nothing.
    const again = await updateOrgGeneral(owner, {
      name: 'Acme Hotels Group',
      timeZone: 'Europe/Copenhagen',
      expectedUpdatedAt: result.general.updatedAt,
    });
    expect(again.changed).toEqual([]);
    expect(await ledgerOf(acme, acme.workspaceId, 'org.updated')).toHaveLength(1);
  });

  it('refuses a bad time zone, a short name and roles without org:update', async () => {
    const { updatedAt } = await getOrgGeneral(owner);
    await expect(
      updateOrgGeneral(owner, { name: 'A', timeZone: 'Mars/Base', expectedUpdatedAt: updatedAt }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    // Offsets (read with the opposite sign by Postgres) and zones outside the list (D-168).
    for (const timeZone of ['+05:00', 'Asia/Tokyo']) {
      await expect(
        updateOrgGeneral(owner, { name: 'Acme Hotels', timeZone, expectedUpdatedAt: updatedAt }),
      ).rejects.toBeInstanceOf(ValidationFailed);
    }
    await expect(
      updateOrgGeneral(actorOf(acme, 'builder'), {
        name: 'Acme',
        timeZone: 'UTC',
        expectedUpdatedAt: updatedAt,
      }),
    ).rejects.toBeInstanceOf(Forbidden);
  });

  let staging: WorkspaceId;

  it('creates a workspace with copied policies and its genesis entry (FR-04)', async () => {
    await withTenant(owner.tenant, (tx) =>
      tx
        .update(policies)
        .set({ maxHops: 5, legalHold: true })
        .where(eq(policies.workspaceId, acme.workspaceId)),
    );
    const created = await createWorkspace(owner, { name: 'Staging', copyPolicies: true });
    staging = created.id;
    const fresh = await createWorkspace(owner, {
      name: 'Sandbox',
      description: 'Try things',
      copyPolicies: false,
    });
    const read = (ws: WorkspaceId) =>
      withTenant({ ...owner.tenant, workspaceIds: [ws] }, (tx) =>
        tx.select().from(policies).where(eq(policies.workspaceId, ws)),
      );
    expect((await read(staging))[0]).toMatchObject({ maxHops: 5, legalHold: true });
    expect((await read(fresh.id))[0]).toMatchObject({ maxHops: 8, legalHold: false });
    const [genesis] = await ledgerOf(acme, staging, 'workspace.created');
    expect(genesis?.payload).toMatchObject({ name: 'Staging', copiedFrom: acme.workspaceId });
    await expect(
      createWorkspace(owner, { name: 'staging', copyPolicies: false }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    await expect(
      createWorkspace(actorOf(acme, 'viewer'), { name: 'Nope', copyPolicies: false }),
    ).rejects.toBeInstanceOf(Forbidden);

    const cards = await listWorkspaceCards(owner);
    expect(cards.map((c) => [c.name, c.primary, c.description])).toEqual([
      ['Production', true, 'Your first workspace'],
      ['Staging', false, 'New workspace'],
      ['Sandbox', false, 'Try things'],
    ]);
  });

  it('renames a workspace with workspace.updated', async () => {
    expect(
      await renameWorkspace(owner, {
        workspaceId: staging,
        name: 'Pre-production',
        description: '',
      }),
    ).toEqual({ changed: true });
    const [entry] = await ledgerOf(acme, staging, 'workspace.updated');
    expect(entry?.payload).toEqual({
      before: { name: 'Staging', description: 'New workspace' },
      after: { name: 'Pre-production', description: null },
    });
    await expect(
      renameWorkspace(owner, { workspaceId: staging, name: 'Sandbox', description: '' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    // A workspace of another organisation is not found.
    await expect(
      renameWorkspace(owner, { workspaceId: other.workspaceId, name: 'Mine', description: '' }),
    ).rejects.toThrow('Workspace not found.');
  });

  it('archives with the typed name, closes the gateway and console, and restores', async () => {
    await expect(
      archiveWorkspace(owner, { workspaceId: acme.workspaceId, confirmName: 'Production' }),
    ).rejects.toThrow('The primary workspace cannot be archived.');
    await expect(
      archiveWorkspace(owner, { workspaceId: staging, confirmName: 'Staging' }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    expect(
      await archiveWorkspace(owner, { workspaceId: staging, confirmName: 'Pre-production' }),
    ).toEqual({
      primaryWorkspaceId: acme.workspaceId,
    });
    expect((await ledgerOf(acme, staging, 'workspace.archived'))[0]?.summary).toBe(
      'Workspace Pre-production archived',
    );
    await expect(send(owner, staging)).rejects.toThrow(
      'This workspace is archived. Restore it in Settings to send events.',
    );
    const switcher = await listOrganisationWorkspaces(owner.tenant);
    expect(switcher.map((w) => w.id)).not.toContain(staging);
    expect(
      await resolveWorkspaceAccess({ id: acme.userId, name: 'Morgan West' }, acme.slug, staging),
    ).toBeNull();
    const cards = await listWorkspaceCards(owner);
    expect(cards.at(-1)).toMatchObject({ id: staging });
    expect(cards.at(-1)?.archivedAt).not.toBeNull();

    await restoreWorkspace(owner, staging);
    expect(await ledgerOf(acme, staging, 'workspace.restored')).toHaveLength(1);
    expect((await send(owner, staging)).accepted).toBe(true);
    expect(
      await resolveWorkspaceAccess({ id: acme.userId, name: 'Morgan West' }, acme.slug, staging),
    ).not.toBeNull();
    await expect(restoreWorkspace(owner, staging)).rejects.toBeInstanceOf(Conflict);
  });

  it('records a plan change request (Owner only) and shows plan and invoices', async () => {
    await expect(
      requestPlanChange(actorOf(acme, 'admin'), { plan: 'team' }),
    ).rejects.toBeInstanceOf(Forbidden);
    await requestPlanChange(owner, { plan: 'business' });
    expect(
      await recordInvoice({
        orgId: acme.orgId,
        number: 'INV-2026-011',
        amountPence: 184_000,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
        issuedAt: '2026-12-02T09:00:00Z',
        status: 'paid',
      }),
    ).toEqual({ created: true });
    expect(
      await recordInvoice({
        orgId: acme.orgId,
        number: 'INV-2026-011',
        amountPence: 184_000,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
        issuedAt: '2026-12-02T09:00:00Z',
        status: 'paid',
      }),
    ).toEqual({ created: false });
    await expect(
      recordInvoice({ orgId: acme.orgId, number: 'bad', amountPence: -1 }),
    ).rejects.toBeInstanceOf(ValidationFailed);
    const billing = await getBilling(owner, { clock });
    expect(billing).toMatchObject({ plan: 'trial', planLabel: 'Trial', usage: null });
    expect(billing.lastPlanRequest?.plan).toBe('business');
    expect(billing.invoices).toEqual([
      expect.objectContaining({ number: 'INV-2026-011', amountPence: 184_000, status: 'paid' }),
    ]);
    expect((await getBilling(actorOf(acme, 'viewer'), { clock })).invoices).toBeNull();
    // Another organisation sees none of it.
    const bravo = await getBilling(actorOf(other), { clock });
    expect(bravo.invoices).toEqual([]);
    expect(bravo.lastPlanRequest).toBeNull();
  });

  it('requests the organisation export once per 24 hours (Owner only)', async () => {
    await expect(requestOrgExport(actorOf(acme, 'admin'), { clock })).rejects.toBeInstanceOf(
      Forbidden,
    );
    expect(await getOrgExportStatus(owner)).toEqual({ lastRequestedAt: null });
    const first = await requestOrgExport(owner, { clock });
    expect(first.lastRequestedAt).not.toBeNull();
    const [entry] = await ledgerOf(acme, acme.workspaceId, 'org.export_requested');
    expect(entry?.summary).toBe('Full organisation export requested');
    await expect(requestOrgExport(owner, { clock })).rejects.toThrow(
      'An export was already requested in the last 24 hours.',
    );
  });

  it('lists export and plan requests across organisations for operations (D-168)', async () => {
    const requests = await listOpsRequests(new Date('2000-01-01T00:00:00Z'));
    const acmeRequests = requests.filter((r) => r.orgId === acme.orgId);
    expect(acmeRequests.map((r) => [r.kind, r.plan])).toEqual([
      ['plan_change', 'business'],
      ['org_export', null],
    ]);
    expect(acmeRequests[0]?.entry.split('#')[0]).toBe(acme.workspaceId);
    expect(acmeRequests[0]?.entry).toMatch(/#\d+$/);
    expect(requests.some((r) => r.orgId === other.orgId)).toBe(false);
    expect(await listOpsRequests(new Date('2100-01-01T00:00:00Z'))).toEqual([]);
  });
});

describe('usage roll-up', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let other: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Usage', 'usage1@nqg.example');
    other = await signUp('Bravo Usage', 'usage2@nqg.example');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('counts this month without test traffic, per organisation, and is idempotent', async () => {
    const owner = actorOf(acme);
    const second = await createWorkspace(owner, { name: 'Second', copyPolicies: true });
    await send(owner, acme.workspaceId);
    await send(owner, acme.workspaceId);
    await send(owner, second.id);
    await send(owner, acme.workspaceId, true);
    await send(actorOf(other), other.workspaceId);

    const targets = await usageRollupTargets();
    expect(targets).toEqual(
      expect.arrayContaining([{ orgId: acme.orgId }, { orgId: other.orgId }]),
    );

    // The events above are stamped with the database clock (now), so count at the real now.
    const now = new Date();
    const period = currentUsagePeriod(now, 'Europe/London');
    const [current, previous] = await rollupOrgUsage(acme.orgId, now);
    expect(current).toMatchObject({ period, events: 3, runs: 0, steps: 0, tokens: 0 });
    expect(current?.ledgerBytes).toBeGreaterThan(0);
    expect(previous?.events).toBe(0);
    await rollupOrgUsage(acme.orgId, now);
    const rows = await withTenant(owner.tenant, (tx) =>
      tx.select().from(usageCounters).where(eq(usageCounters.orgId, acme.orgId)),
    );
    expect(rows).toHaveLength(2);
    const billing = await getBilling(owner, { clock: { now: () => now } });
    expect(billing.usage).toMatchObject({ period, events: 3 });

    const [bravo] = await rollupOrgUsage(other.orgId, now);
    expect(bravo?.events).toBe(1);
  });

  it('names the month in the organisation time zone', () => {
    const lateNight = new Date('2026-11-30T23:30:00.000Z');
    expect(currentUsagePeriod(lateNight, 'UTC')).toBe('2026-11');
    expect(currentUsagePeriod(lateNight, 'Europe/Copenhagen')).toBe('2026-12');
    expect(currentUsagePeriod(lateNight, 'Not/AZone')).toBe('2026-11');
  });
});
