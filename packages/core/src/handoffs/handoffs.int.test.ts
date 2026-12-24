// Hand-offs against the real migrations and roles (D-275, D-276, SEC-01): the settings and the
// contract (Owner and Admin), a `conversation.handoff` event raising one hand-off per conversation
// through the gateway's router (ledger, bell, delivery jobs), and "Give back to agent".

import {
  closeDatabase,
  configureDatabase,
  conversationHandoffs,
  type JobQueue,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter, openHandoffOf, publish } from '@weir/gateway';
import {
  Conflict,
  Forbidden,
  HANDOFF_CONTRACT_NAME,
  QUEUE_NAMES,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import {
  addHandoffContract,
  countOpenHandoffs,
  getHandoff,
  getHandoffSettings,
  giveBackHandoff,
  type HandoffActor,
  listHandoffs,
  saveHandoffSettings,
} from './manage';

const { ledgerEntries, notifications } = schema;
const HSC_ELSEWHERE = 'hsc_01h455vb4pex5vsknk084sn02q';

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `handoffs${counter}@weir.example`,
      password: 'correct horse battery staple',
      organisationName: `Hand-offs ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): HandoffActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

const tenantOf = (created: SignUpCreated): TenantCtx => actorOf(created).tenant;

function recordingQueue(): JobQueue & { sent: { queue: string; data: unknown; key?: string }[] } {
  const sent: { queue: string; data: unknown; key?: string }[] = [];
  return {
    sent,
    async send(_tx, queue, data, options) {
      sent.push({ queue, data, ...(options?.singletonKey ? { key: options.singletonKey } : {}) });
      return String(sent.length);
    },
    async schedule(_tx, queue, data) {
      sent.push({ queue, data });
      return String(sent.length);
    },
    async cancelQueued() {
      return 0;
    },
  };
}

async function handOff(created: SignUpCreated, queue: JobQueue, conversationId: string) {
  return publish(
    tenantOf(created),
    {
      workspaceId: created.workspaceId,
      name: HANDOFF_CONTRACT_NAME,
      data: { reason: 'The guest asked for a person.', summary: 'Wants a late checkout.' },
      source: { kind: 'human', id: created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: created.userId },
      meta: { conversationId },
    },
    { clock: { now: () => new Date() }, router: createFlowRouter({ queue }) },
  );
}

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('hand-off settings and contract (D-275)', () => {
  it('reads the defaults, adds the contract once and saves the points', async () => {
    const acme = await signUp();
    const owner = actorOf(acme);
    const initial = await getHandoffSettings(owner, acme.workspaceId);
    expect(initial).toMatchObject({
      bellRole: 'approver',
      teams: true,
      hubspot: true,
      hubspotComment: true,
      hubspotAssignees: [],
      contractId: null,
      hubspotConnections: [],
    });

    const added = await addHandoffContract(owner, acme.workspaceId);
    expect(added.contractId).toMatch(/^ctr_/);
    await expect(addHandoffContract(owner, acme.workspaceId)).rejects.toBeInstanceOf(Conflict);

    // An assignee of a HubSpot account this workspace does not have is refused.
    await expect(
      saveHandoffSettings(owner, acme.workspaceId, {
        bellRole: 'builder',
        teams: false,
        hubspot: true,
        hubspotComment: false,
        hubspotAssignees: [{ connectionId: HSC_ELSEWHERE, actorId: 'A-1', name: 'Desk' }],
      }),
    ).rejects.toBeInstanceOf(ValidationFailed);

    const saved = await saveHandoffSettings(owner, acme.workspaceId, {
      bellRole: 'builder',
      teams: false,
      hubspot: true,
      hubspotComment: false,
      hubspotAssignees: [],
    });
    expect(saved).toMatchObject({ bellRole: 'builder', teams: false, hubspotComment: false });
    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ type: ledgerEntries.type, payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'handoff.settings_updated')),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.payload).toMatchObject({
      before: { bellRole: 'approver' },
      after: { bellRole: 'builder', teams: false },
    });
  });

  it('lets only owners and admins manage them', async () => {
    const acme = await signUp();
    for (const role of ['builder', 'approver', 'viewer']) {
      await expect(
        getHandoffSettings(actorOf(acme, role), acme.workspaceId),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(
        addHandoffContract(actorOf(acme, role), acme.workspaceId),
      ).rejects.toBeInstanceOf(Forbidden);
    }
    expect(await getHandoffSettings(actorOf(acme, 'admin'), acme.workspaceId)).toMatchObject({
      contractId: null,
    });
  });
});

describe('a conversation.handoff event (D-276)', () => {
  it('raises one hand-off per conversation, then gives it back once', async () => {
    const acme = await signUp();
    const owner = actorOf(acme);
    await addHandoffContract(owner, acme.workspaceId);
    const queue = recordingQueue();

    const first = await handOff(acme, queue, 'web-conv-1');
    expect(first.event.status).toBe('accepted');
    const open = await listHandoffs(owner, acme.workspaceId, { status: 'open' });
    expect(open).toHaveLength(1);
    const handoff = open[0];
    if (!handoff) throw new Error('no hand-off');
    expect(handoff).toMatchObject({
      status: 'open',
      trigger: 'contract',
      reason: 'The guest asked for a person.',
      summary: 'Wants a late checkout.',
      conversationId: 'web-conv-1',
      channel: 'webchat',
      eventId: first.event.id,
      deliveries: { guest: { state: 'pending' } },
    });
    // The guest's line goes out after commit, once per hand-off.
    expect(queue.sent).toContainEqual({
      queue: QUEUE_NAMES.handoffDeliver,
      data: {
        orgId: acme.orgId,
        workspaceId: acme.workspaceId,
        handoffId: handoff.id,
        part: 'guest',
      },
      key: `${handoff.id}:guest`,
    });
    expect(
      await withTenant(tenantOf(acme), (tx) => openHandoffOf(tx, acme.workspaceId, 'web-conv-1')),
    ).toBe(handoff.id);

    // A second hand-off of the same conversation finds the first.
    await handOff(acme, queue, 'web-conv-1');
    expect(await listHandoffs(owner, acme.workspaceId, {})).toHaveLength(1);

    // The ledger records it without the reason; the bell rings for the owner.
    const raised = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ payload: ledgerEntries.payload, summary: ledgerEntries.summary })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'handoff.raised')),
    );
    expect(raised).toHaveLength(1);
    expect(JSON.stringify(raised[0])).not.toContain('late checkout');
    expect(JSON.stringify(raised[0])).not.toContain('asked for a person');
    const bell = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ href: notifications.href, userId: notifications.userId })
        .from(notifications)
        .where(
          and(eq(notifications.kind, 'handoff_requested'), eq(notifications.userId, acme.userId)),
        ),
    );
    expect(bell).toEqual([{ href: `handoffs?handoff=${handoff.id}`, userId: acme.userId }]);

    // Viewers read; they cannot give it back.
    expect((await getHandoff(actorOf(acme, 'viewer'), acme.workspaceId, handoff.id)).id).toBe(
      handoff.id,
    );
    await expect(
      giveBackHandoff(actorOf(acme, 'viewer'), acme.workspaceId, handoff.id),
    ).rejects.toBeInstanceOf(Forbidden);

    // The side panel's count (D-354): viewers read it too.
    expect(await countOpenHandoffs(actorOf(acme, 'viewer'), acme.workspaceId)).toBe(1);
    const returned = await giveBackHandoff(owner, acme.workspaceId, handoff.id);
    expect(await countOpenHandoffs(owner, acme.workspaceId)).toBe(0);
    expect(returned).toMatchObject({ status: 'returned', returnedBy: 'Morgan West' });
    await expect(giveBackHandoff(owner, acme.workspaceId, handoff.id)).rejects.toBeInstanceOf(
      Conflict,
    );
    expect(
      await withTenant(tenantOf(acme), (tx) => openHandoffOf(tx, acme.workspaceId, 'web-conv-1')),
    ).toBeNull();
    const back = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ seq: ledgerEntries.seq })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'handoff.returned')),
    );
    expect(back).toHaveLength(1);

    // A new hand-off of the same conversation is a new row.
    await handOff(acme, queue, 'web-conv-1');
    const rows = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ status: conversationHandoffs.status })
        .from(conversationHandoffs)
        .where(eq(conversationHandoffs.conversationId, 'web-conv-1')),
    );
    expect(rows.map((r) => r.status).sort()).toEqual(['open', 'returned']);
  });

  it('keeps each organisation to its own hand-offs', async () => {
    const acme = await signUp();
    const other = await signUp();
    await addHandoffContract(actorOf(acme), acme.workspaceId);
    await handOff(acme, recordingQueue(), 'web-conv-2');
    const [mine] = await listHandoffs(actorOf(acme), acme.workspaceId, {});
    if (!mine) throw new Error('no hand-off');
    expect(await listHandoffs(actorOf(other), other.workspaceId, {})).toEqual([]);
    expect(await countOpenHandoffs(actorOf(acme), acme.workspaceId)).toBe(1);
    expect(await countOpenHandoffs(actorOf(other), other.workspaceId)).toBe(0);
    await expect(countOpenHandoffs(actorOf(other), acme.workspaceId)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(giveBackHandoff(actorOf(other), acme.workspaceId, mine.id)).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(getHandoff(actorOf(other), other.workspaceId, mine.id)).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});
