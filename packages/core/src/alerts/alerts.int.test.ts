// Delegation (D-279), out-of-office cover (D-280), alert preferences and browser devices (D-281,
// D-282) and alert delivery against the real migrations and roles. The engine's workers are not
// part of @weir/core: the delivery tests call the services the workers call, with a fake SMTP
// sender and a fake push service.

import { createECDH, randomBytes } from 'node:crypto';
import type { EmailMessage } from '@weir/auth/email';
import {
  alertsChannel,
  closeDatabase,
  configureDatabase,
  createNotifier,
  inAppChannel,
  type JobQueue,
  newId,
  type PushSubscriptionId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import { verify } from '@weir/ledger';
import {
  blankFlowDraft,
  Conflict,
  type FlowDraft,
  Forbidden,
  NotFound,
  QUEUE_NAMES,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { and, asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideApproval } from '../approvals/decide';
import { delegateApproval, listApprovalDelegates } from '../approvals/delegate';
import { getApproval, listApprovalCovers, listApprovals } from '../approvals/inbox';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { endCover, endOwnCover, getOutOfOffice, listCovers, saveOutOfOffice } from './covers';
import { deliverAlertEmail, deliverPushAlert } from './deliver';
import {
  addPushDevice,
  getAlertSettings,
  removePushDevice,
  saveAlertPreferences,
} from './preferences';

const { approvals, ledgerEntries, members, notifications, pushSubscriptions, runs, steps, users } =
  schema;
const EVENT = 'guest.refund.requested';
const NOW = new Date('2026-12-05T10:00:00.000Z');
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));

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

interface Sent {
  queue: string;
  data: Record<string, unknown>;
}

function recordingQueue(): JobQueue & { sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    async send(_tx, queue, data) {
      sent.push({ queue, data: data as Record<string, unknown> });
      return String(sent.length);
    },
    async schedule() {
      return '1';
    },
    async cancelQueued() {
      return 0;
    },
  };
}

interface Person {
  id: UserId;
  name: string;
  role: string;
}

interface Org {
  created: SignUpCreated;
  ws: WorkspaceId;
  owner: Person;
  admin: Person;
  approver: Person;
  approver2: Person;
  viewer: Person;
}

/** Identity rows have no RLS: any tenant transaction may write them in a test. */
async function identity(write: Parameters<typeof withTenant>[1]) {
  return withTenant(
    { orgId: newId('org'), workspaceIds: [], actor: { kind: 'system', id: 't', label: 't' } },
    write,
  );
}

async function addMember(created: SignUpCreated, name: string, role: string): Promise<Person> {
  const id = newId('usr');
  await identity(async (tx) => {
    await tx.insert(users).values({ id, name, email: `${id}@alerts.example`, emailVerified: true });
  });
  await withTenant(
    actorOf(created, { id: created.userId, name: 'Morgan West', role: 'owner' }).tenant,
    (tx) =>
      tx
        .insert(members)
        .values({ id: newId('mem'), orgId: created.orgId, userId: id, role, status: 'active' }),
  );
  return { id, name, role };
}

function actorOf(created: SignUpCreated, person: Person) {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: person.id,
      actor: { kind: 'user', id: person.id, label: person.name },
    } satisfies TenantCtx,
    role: person.role,
    user: { id: person.id, name: person.name },
    workspace: { id: created.workspaceId },
  };
}

async function setup(): Promise<Org> {
  counter += 1;
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@alerts.example`,
      password: 'correct horse battery staple',
      organisationName: `Alerts ${counter}`,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  const owner: Person = { id: created.userId, name: 'Morgan West', role: 'owner' };
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  const draft: FlowDraft = {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'ok',
        type: 'approval',
        name: 'Finance approval',
        x: 400,
        y: 180,
        cfg: { title: 'Refund needs Finance approval', role: 'approver', sla: 'PT4H' },
      },
      {
        id: 'pay',
        type: 'emit',
        name: 'Tell guest',
        x: 700,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [
      { id: 'n1-ok-out', from: 'n1', to: 'ok', port: 'out' },
      { id: 'ok-pay-approved', from: 'ok', to: 'pay', port: 'approved' },
    ],
  };
  const ownerActor = actorOf(created, owner);
  const flow = await createFlow(ownerActor, created.workspaceId, { name: 'Refunds', draft });
  await publishFlow(ownerActor, created.workspaceId, flow.id, {
    expectedRevision: 1,
    note: 'First version',
  });
  return {
    created,
    ws: created.workspaceId,
    owner,
    admin: await addMember(created, 'Ada Admin', 'admin'),
    approver: await addMember(created, 'Priya Shah', 'approver'),
    approver2: await addMember(created, 'Tom Reid', 'approver'),
    viewer: await addMember(created, 'Vic Viewer', 'viewer'),
  };
}

const as = (org: Org, person: Person) => actorOf(org.created, person);

/** Starts a run and parks it at an approval step needing `role`, as the engine does. */
async function parked(org: Org, role: 'approver' | 'admin' | 'owner' = 'approver') {
  const tenant = as(org, org.owner).tenant;
  const result = await publish(
    tenant,
    {
      workspaceId: org.ws,
      name: EVENT,
      data: { reservationId: 'AA-26001', note: 'secret payload text' },
      source: { kind: 'human', id: org.owner.id, label: 'Morgan West' },
      principal: { kind: 'session', userId: org.owner.id },
    },
    { clock: { now: () => NOW }, router: createFlowRouter({ queue: recordingQueue() }) },
  );
  const runId = result.routed.runIds[0] as RunId | undefined;
  if (!runId) throw new Error('no run');
  const stepId = newId('stp');
  const approvalId = newId('apr');
  await withTenant(tenant, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) throw new Error('run not found');
    await tx
      .update(runs)
      .set({
        status: 'waiting',
        cursor: 'ok',
        startedAt: NOW.toISOString(),
        waitFor: { kind: 'approval', nodeId: 'ok', stepId, since: NOW.toISOString() },
      })
      .where(eq(runs.id, runId));
    await tx.insert(steps).values({
      id: stepId,
      orgId: org.created.orgId,
      workspaceId: org.ws,
      runId,
      nodeId: 'ok',
      name: 'Finance approval',
      type: 'approval',
      status: 'waiting',
      startedAt: NOW.toISOString(),
    });
    await tx.insert(approvals).values({
      id: approvalId,
      orgId: org.created.orgId,
      workspaceId: org.ws,
      runId,
      stepId,
      flowId: run.flowId,
      nodeId: 'ok',
      stepName: 'Finance approval',
      title: 'Refund needs Finance approval',
      role,
      sla: 'PT4H',
      slaDueAt: '2026-12-05T14:00:00.000Z',
      risk: 'high',
      context: { reservationId: 'AA-26001', note: 'secret payload text' },
      correlationId: run.correlationId,
    });
  });
  return { runId, approvalId };
}

async function ledgerOf(org: Org) {
  return withTenant(as(org, org.owner).tenant, (tx) =>
    tx.select().from(ledgerEntries).orderBy(asc(ledgerEntries.workspaceId), asc(ledgerEntries.seq)),
  );
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection.');
}

function browser() {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  return {
    p256dh: ua.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
}

function vapidKeys() {
  for (;;) {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const privateKey = ecdh.getPrivateKey();
    if (privateKey.length === 32) {
      return {
        WEIR_VAPID_PUBLIC_KEY: ecdh.getPublicKey().toString('base64url'),
        WEIR_VAPID_PRIVATE_KEY: privateKey.toString('base64url'),
      };
    }
  }
}

describe('delegateApproval (D-279)', () => {
  it('assigns the approval, records it, tells the delegate, and leaves everyone able to decide', async () => {
    const org = await setup();
    const { approvalId, runId } = await parked(org);
    const queue = recordingQueue();
    await saveAlertPreferences(as(org, org.approver2), {
      email: ['approval_delegated'],
      push: [],
    });
    const result = await delegateApproval(
      as(org, org.approver),
      org.ws,
      approvalId,
      { toUserId: org.approver2.id },
      { now: () => NOW, notifier: createNotifier([inAppChannel, alertsChannel(queue)]) },
    );
    expect(result).toEqual({
      approvalId,
      delegatedTo: org.approver2.id,
      delegatedToName: 'Tom Reid',
      delegatedAt: NOW.toISOString(),
    });
    const entry = (await ledgerOf(org)).find((e) => e.type === 'approval.delegated');
    expect(entry).toMatchObject({
      summary: 'Finance approval delegated (Refunds)',
      actor: { kind: 'user', id: org.approver.id },
      subject: { kind: 'approval', id: approvalId },
      payload: {
        approvalId,
        runId,
        role: 'approver',
        delegatedTo: org.approver2.id,
        delegatedBy: org.approver.id,
        previousDelegate: null,
        coveringFor: null,
      },
    });
    expect(JSON.stringify(entry)).not.toContain('Tom');
    expect((await verify(as(org, org.owner).tenant, org.ws)).ok).toBe(true);

    // The bell for the delegate only, and the email they asked for.
    const bells = await withTenant(as(org, org.approver2).tenant, (tx) =>
      tx.select().from(notifications).where(eq(notifications.kind, 'approval_delegated')),
    );
    expect(bells.map((b) => [b.userId, b.title, b.body])).toEqual([
      [
        org.approver2.id,
        'Approval delegated to you',
        'Refund needs Finance approval · Refunds · from Priya Shah',
      ],
    ]);
    expect(queue.sent).toEqual([
      {
        queue: QUEUE_NAMES.notificationEmail,
        data: {
          orgId: org.created.orgId,
          workspaceId: org.ws,
          userId: org.approver2.id,
          kind: 'approval_delegated',
          approvalId,
        },
      },
    ]);

    // The inbox says who has it, to them and to others.
    const mine = await getApproval(as(org, org.approver2), approvalId);
    expect(mine).toMatchObject({
      delegatedToYou: true,
      delegatedToName: 'Tom Reid',
      delegatedByName: 'Priya Shah',
      canDecide: true,
      canDelegate: true,
    });
    const [listed] = await listApprovals(as(org, org.admin), {});
    expect(listed).toMatchObject({ delegatedToYou: false, delegatedToName: 'Tom Reid' });

    // The one who delegated may still decide; the first decision wins.
    await decideApproval(
      as(org, org.approver),
      org.ws,
      approvalId,
      { decision: 'approved' },
      {
        now: () => NOW,
        queue: recordingQueue(),
        notifier: createNotifier(),
      },
    );
    const after = await getApproval(as(org, org.approver2), approvalId);
    expect(after).toMatchObject({
      status: 'approved',
      delegatedToName: null,
      delegatedToYou: false,
    });
    const late = await rejection(
      delegateApproval(as(org, org.approver2), org.ws, approvalId, { toUserId: org.admin.id }),
    );
    expect(late).toBeInstanceOf(Conflict);
  });

  it('refuses the delegator, members who may not decide it, strangers and non-deciders', async () => {
    const org = await setup();
    const { approvalId } = await parked(org, 'admin');
    const notifier = createNotifier();
    const delegate = (who: Person, to: string) =>
      rejection(delegateApproval(as(org, who), org.ws, approvalId, { toUserId: to }, { notifier }));
    expect(await delegate(org.admin, org.admin.id)).toBeInstanceOf(ValidationFailed);
    // An approver may not decide an approval that needs an Admin, so may not be handed it.
    const notEligible = await delegate(org.admin, org.approver.id);
    expect(notEligible).toBeInstanceOf(ValidationFailed);
    expect((notEligible as Error).message).toBe(
      'Choose a member who can decide this approval: an admin or owner.',
    );
    expect(await delegate(org.admin, org.viewer.id)).toBeInstanceOf(ValidationFailed);
    expect(await delegate(org.admin, newId('usr'))).toBeInstanceOf(ValidationFailed);
    expect(await delegate(org.approver, org.owner.id)).toBeInstanceOf(Forbidden);
    expect(await delegate(org.viewer, org.owner.id)).toBeInstanceOf(Forbidden);
    expect(
      await rejection(
        delegateApproval(as(org, org.admin), org.ws, newId('apr'), { toUserId: org.owner.id }),
      ),
    ).toBeInstanceOf(NotFound);

    await delegateApproval(
      as(org, org.admin),
      org.ws,
      approvalId,
      { toUserId: org.owner.id },
      { notifier },
    );
    expect(await delegate(org.admin, org.owner.id)).toBeInstanceOf(ValidationFailed);

    const options = await listApprovalDelegates(as(org, org.admin), approvalId);
    expect(options.map((o) => o.name)).toEqual(['Morgan West']);
    const forApprovers = await listApprovalDelegates(
      as(org, org.owner),
      (await parked(org)).approvalId,
    );
    expect(forApprovers.map((o) => o.name)).toEqual(['Ada Admin', 'Priya Shah', 'Tom Reid']);
  });
});

describe('out-of-office cover (D-280)', () => {
  it('sets, shows, changes and ends a cover, and records each change', async () => {
    const org = await setup();
    const me = as(org, org.admin);
    const view = await getOutOfOffice(me, { now: () => NOW });
    expect(view).toMatchObject({
      canCover: true,
      cover: null,
      covering: [],
      today: '2026-12-05',
      timeZone: 'Europe/London',
    });
    expect(view.options.map((o) => o.name)).toEqual(['Morgan West', 'Priya Shah', 'Tom Reid']);

    const set = await saveOutOfOffice(
      me,
      { coverUserId: org.approver.id, startsOn: '2026-12-07', endsOn: '2026-12-11' },
      { now: () => NOW },
    );
    expect(set).toMatchObject({
      userName: 'Ada Admin',
      coverName: 'Priya Shah',
      state: 'upcoming',
    });
    const moved = await saveOutOfOffice(
      me,
      { coverUserId: org.approver2.id, startsOn: '2026-12-05', endsOn: '2026-12-11' },
      { now: () => NOW },
    );
    expect(moved).toMatchObject({ id: set.id, coverName: 'Tom Reid', state: 'active' });
    expect((await getOutOfOffice(as(org, org.approver2), { now: () => NOW })).covering).toEqual([
      expect.objectContaining({ userName: 'Ada Admin', endsOn: '2026-12-11' }),
    ]);

    expect(await listCovers(as(org, org.owner), { now: () => NOW })).toHaveLength(1);
    expect(await rejection(listCovers(as(org, org.approver), { now: () => NOW }))).toBeInstanceOf(
      Forbidden,
    );
    await endOwnCover(me, { now: () => NOW });
    expect((await getOutOfOffice(me, { now: () => NOW })).cover).toBeNull();
    expect(await rejection(endOwnCover(me, { now: () => NOW }))).toBeInstanceOf(NotFound);

    const again = await saveOutOfOffice(
      me,
      { coverUserId: org.approver.id, startsOn: '2026-12-20', endsOn: '2026-12-24' },
      { now: () => NOW },
    );
    expect(
      await rejection(endCover(as(org, org.approver), again.id, { now: () => NOW })),
    ).toBeInstanceOf(Forbidden);
    await endCover(as(org, org.owner), again.id, { now: () => NOW });
    expect(await listCovers(as(org, org.owner), { now: () => NOW })).toEqual([]);

    const entries = (await ledgerOf(org)).filter((e) => e.type.startsWith('member.cover'));
    expect(entries.map((e) => [e.type, e.actor.id])).toEqual([
      ['member.cover_set', org.admin.id],
      ['member.cover_set', org.admin.id],
      ['member.cover_ended', org.admin.id],
      ['member.cover_set', org.admin.id],
      ['member.cover_ended', org.owner.id],
    ]);
    expect(entries[4]?.payload).toMatchObject({ userId: org.admin.id, endedBy: org.owner.id });
    expect(JSON.stringify(entries)).not.toContain('Priya');
  });

  it('refuses itself, a cover who may not decide, past days and roles with nothing to cover', async () => {
    const org = await setup();
    const save = (who: Person, input: { coverUserId: string; startsOn: string; endsOn: string }) =>
      rejection(saveOutOfOffice(as(org, who), input, { now: () => NOW }));
    const days = { startsOn: '2026-12-07', endsOn: '2026-12-09' };
    expect(await save(org.admin, { coverUserId: org.admin.id, ...days })).toBeInstanceOf(
      ValidationFailed,
    );
    expect(await save(org.admin, { coverUserId: org.viewer.id, ...days })).toBeInstanceOf(
      ValidationFailed,
    );
    expect(await save(org.admin, { coverUserId: newId('usr'), ...days })).toBeInstanceOf(
      ValidationFailed,
    );
    expect(
      await save(org.admin, {
        coverUserId: org.approver.id,
        startsOn: '2026-12-01',
        endsOn: '2026-12-04',
      }),
    ).toBeInstanceOf(ValidationFailed);
    expect(await save(org.viewer, { coverUserId: org.approver.id, ...days })).toBeInstanceOf(
      Forbidden,
    );
  });

  it('lets the cover decide what the away member could, while the cover lasts', async () => {
    const org = await setup();
    const { approvalId } = await parked(org, 'admin');
    await saveOutOfOffice(
      as(org, org.admin),
      { coverUserId: org.approver.id, startsOn: '2026-12-05', endsOn: '2026-12-06' },
      { now: () => NOW },
    );
    const decide = (now: Date) =>
      decideApproval(
        as(org, org.approver),
        org.ws,
        approvalId,
        { decision: 'approved' },
        {
          now: () => now,
          queue: recordingQueue(),
          notifier: createNotifier(),
        },
      );
    // The day after the cover ended, the approver is an approver again.
    expect(await rejection(decide(new Date('2026-12-07T09:00:00.000Z')))).toBeInstanceOf(Forbidden);
    // Another approver covers no one.
    expect(
      await rejection(
        decideApproval(
          as(org, org.approver2),
          org.ws,
          approvalId,
          { decision: 'approved' },
          {
            now: () => NOW,
            queue: recordingQueue(),
            notifier: createNotifier(),
          },
        ),
      ),
    ).toBeInstanceOf(Forbidden);
    await decide(NOW);
    const entry = (await ledgerOf(org)).find((e) => e.type === 'approval.granted');
    expect(entry).toMatchObject({
      actor: { id: org.approver.id },
      payload: { approvalId, coveringFor: org.admin.id },
    });
  });

  it('shows the cover in the inbox and sends the away member’s notices to the cover too', async () => {
    const org = await setup();
    const today = (await getOutOfOffice(as(org, org.admin))).today;
    await saveOutOfOffice(as(org, org.admin), {
      coverUserId: org.approver.id,
      startsOn: today,
      endsOn: today,
    });
    const { approvalId } = await parked(org, 'admin');
    const reader = as(org, org.approver);
    expect(await listApprovalCovers(reader)).toEqual([{ name: 'Ada Admin', endsOn: today }]);
    expect(await listApprovalCovers(as(org, org.approver2))).toEqual([]);
    expect(await getApproval(reader, approvalId)).toMatchObject({
      coveringFor: 'Ada Admin',
      canDecide: true,
      decideBlocked: null,
      canDelegate: true,
    });
    expect(await getApproval(as(org, org.approver2), approvalId)).toMatchObject({
      coveringFor: null,
      canDecide: false,
      canDelegate: false,
    });

    // An approval needing an Admin reaches the cover's bell while the Admin is away.
    const notifier = createNotifier([inAppChannel]);
    const { approvalId: second } = await parked(org, 'admin');
    await withTenant(as(org, org.owner).tenant, (tx) =>
      notifier.notify(tx, as(org, org.owner).tenant, {
        workspaceId: org.ws,
        now: new Date(),
        notice: {
          kind: 'approval_needed',
          approvalId: second,
          title: 'Refund needs Finance approval',
          flowName: 'Refunds',
          role: 'admin',
          test: false,
        },
      }),
    );
    // Bells are each member's own (RLS): read them as each member.
    const bellsOf = async (person: Person) =>
      withTenant(as(org, person).tenant, (tx) =>
        tx
          .select({ userId: notifications.userId })
          .from(notifications)
          .where(
            and(eq(notifications.kind, 'approval_needed'), eq(notifications.subjectId, second)),
          ),
      );
    for (const person of [org.owner, org.admin, org.approver]) {
      expect(await bellsOf(person)).toEqual([{ userId: person.id }]);
    }
    expect(await bellsOf(org.approver2)).toEqual([]);
  });
});

describe('alert settings (D-281, D-282)', () => {
  it('saves the person’s own choices', async () => {
    const org = await setup();
    const me = as(org, org.approver);
    expect(await getAlertSettings(me, { env: {} })).toEqual({
      preferences: {
        email: [],
        push: ['approval_needed', 'approval_sla_breached', 'approval_delegated'],
      },
      devices: [],
      pushKey: null,
    });
    await saveAlertPreferences(me, { email: ['approval_delegated', 'approval_needed'], push: [] });
    expect((await getAlertSettings(me, { env: {} })).preferences).toEqual({
      email: ['approval_needed', 'approval_delegated'],
      push: [],
    });
    expect((await getAlertSettings(as(org, org.admin), { env: {} })).preferences.email).toEqual([]);
    expect(
      await rejection(saveAlertPreferences(me, { email: ['run_failed'], push: [] } as never)),
    ).toBeInstanceOf(ValidationFailed);
  });

  it('stores browsers sealed, refreshes a known one, and removes them', async () => {
    const org = await setup();
    const me = as(org, org.approver);
    const env = vapidKeys();
    const endpoint = 'https://fcm.googleapis.com/fcm/send/device-1';
    const input = { endpoint, keys: browser(), deviceLabel: 'Chrome on Windows' };
    expect(await rejection(addPushDevice(me, input, { vault, env: {} }))).toBeInstanceOf(
      ValidationFailed,
    );
    expect(
      await rejection(
        addPushDevice(me, { ...input, endpoint: 'https://evil.example/push' }, { vault, env }),
      ),
    ).toBeInstanceOf(ValidationFailed);
    const device = await addPushDevice(me, input, { vault, env });
    expect(device).toMatchObject({
      deviceLabel: 'Chrome on Windows',
      endpointHost: 'fcm.googleapis.com',
      lastError: null,
    });
    expect(JSON.stringify(device)).not.toContain('device-1');
    const again = await addPushDevice(me, { ...input, deviceLabel: 'Chrome' }, { vault, env });
    expect(again).toMatchObject({ id: device.id, deviceLabel: 'Chrome' });
    const settings = await getAlertSettings(me, { env });
    expect(settings.pushKey).toBe(env.WEIR_VAPID_PUBLIC_KEY);
    expect(settings.devices.map((d) => d.id)).toEqual([device.id]);
    const [row] = await withTenant(me.tenant, (tx) =>
      tx
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.id, device.id as PushSubscriptionId)),
    );
    expect(row?.subscriptionEnc).not.toContain('device-1');

    // Someone else's device is not found, even in the same organisation.
    expect(await rejection(removePushDevice(as(org, org.admin), { id: device.id }))).toBeInstanceOf(
      NotFound,
    );
    await removePushDevice(me, { endpoint });
    expect((await getAlertSettings(me, { env })).devices).toEqual([]);
    await removePushDevice(me, { endpoint });
  });
});

describe('alert delivery (D-281, D-282)', () => {
  it('emails the title, flow, SLA and link only, and only while it still applies', async () => {
    const org = await setup();
    const { approvalId } = await parked(org);
    const sent: EmailMessage[] = [];
    const deps = {
      sendEmail: async (message: EmailMessage) => {
        sent.push(message);
      },
      consoleUrl: 'https://console.weir.test',
    };
    const job = {
      orgId: org.created.orgId,
      workspaceId: org.ws,
      userId: org.approver.id,
      kind: 'approval_needed',
      approvalId,
    };
    expect(await deliverAlertEmail(job, deps)).toBe('skipped');
    await saveAlertPreferences(as(org, org.approver), { email: ['approval_needed'], push: [] });
    expect(await deliverAlertEmail(job, deps)).toBe('delivered');
    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email?.to).toBe(`${org.approver.id}@alerts.example`);
    expect(email?.subject).toBe('Approval needed · Refunds');
    expect(email?.text).toContain('Refund needs Finance approval');
    expect(email?.text).toContain('4 hours, due 14:00 on 5 Dec 2026 (Europe/London)');
    expect(email?.text).toContain(
      `https://console.weir.test/${encodeURIComponent((await slugOf(org)) ?? '')}/${org.ws}/approvals?approval=${approvalId}`,
    );
    expect(`${email?.text}${email?.html}`).not.toContain('secret payload');
    expect(`${email?.text}${email?.html}`).not.toContain('AA-26001');

    expect(await deliverAlertEmail({ ...job, title: 'x' }, deps)).toBe('skipped');
    expect(await deliverAlertEmail(job, { ...deps, sendEmail: null })).toBe('skipped');
    // A refused send is retried with the reply code only, never the address the relay quoted.
    const refused = await rejection(
      deliverAlertEmail(job, {
        ...deps,
        sendEmail: async (message: EmailMessage) => {
          throw Object.assign(new Error(`550 5.1.1 <${message.to}>: Recipient rejected`), {
            responseCode: 550,
          });
        },
      }),
    );
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe('The alert email could not be sent (SMTP 550).');
    await decideApproval(
      as(org, org.owner),
      org.ws,
      approvalId,
      { decision: 'approved' },
      {
        now: () => NOW,
        queue: recordingQueue(),
        notifier: createNotifier(),
      },
    );
    expect(await deliverAlertEmail(job, deps)).toBe('skipped');
    expect(sent).toHaveLength(1);
  });

  it('pushes a title and a link, removes expired devices and retries what may pass later', async () => {
    const org = await setup();
    const { approvalId } = await parked(org);
    const me = as(org, org.approver);
    const env = vapidKeys();
    const vapid = { publicKey: env.WEIR_VAPID_PUBLIC_KEY, privateKey: env.WEIR_VAPID_PRIVATE_KEY };
    const device = await addPushDevice(
      me,
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/d1',
        keys: browser(),
        deviceLabel: 'Laptop',
      },
      { vault, env },
    );
    const calls: { url: string; headers: Headers; bytes: number }[] = [];
    let status = 201;
    const fetch = async (url: string, init: RequestInit) => {
      calls.push({
        url,
        headers: new Headers(init.headers),
        bytes: (init.body as Uint8Array).byteLength,
      });
      return new Response(null, { status });
    };
    const job = {
      orgId: org.created.orgId,
      workspaceId: org.ws,
      userId: org.approver.id,
      kind: 'approval_needed',
      approvalId,
      subscriptionId: device.id,
    };
    const deps = {
      vault,
      vapid,
      consoleUrl: 'https://console.weir.test',
      fetch,
      clock: { now: () => NOW },
    };
    expect(await deliverPushAlert(job, deps)).toBe('delivered');
    expect(calls[0]?.url).toBe('https://fcm.googleapis.com/fcm/send/d1');
    expect(calls[0]?.headers.get('content-encoding')).toBe('aes128gcm');
    expect(calls[0]?.headers.get('ttl')).toBe('86400');
    expect(calls[0]?.headers.get('authorization')).toMatch(/^vapid t=.+, k=/);
    expect((await getAlertSettings(me, { env })).devices[0]).toMatchObject({
      lastDeliveredAt: NOW.toISOString(),
      lastError: null,
    });

    status = 503;
    expect(await rejection(deliverPushAlert(job, deps))).toMatchObject({ retryable: true });
    expect((await getAlertSettings(me, { env })).devices[0]?.lastError).toBe(
      'The push service could not be reached.',
    );
    status = 400;
    expect(await deliverPushAlert(job, deps)).toBe('refused');
    expect((await getAlertSettings(me, { env })).devices[0]?.lastError).toBe(
      'The push service refused the alert (HTTP 400).',
    );

    // Turned off for this kind: nothing is sent.
    await saveAlertPreferences(me, { email: [], push: ['approval_delegated'] });
    const before = calls.length;
    expect(await deliverPushAlert(job, deps)).toBe('skipped');
    expect(calls).toHaveLength(before);
    await saveAlertPreferences(me, { email: [], push: ['approval_needed'] });

    status = 410;
    expect(await deliverPushAlert(job, deps)).toBe('removed');
    expect((await getAlertSettings(me, { env })).devices).toEqual([]);
    expect(await deliverPushAlert(job, deps)).toBe('skipped');
    expect(await deliverPushAlert(job, { ...deps, vapid: null })).toBe('skipped');
  });
});

async function slugOf(org: Org) {
  const [row] = await withTenant(as(org, org.owner).tenant, (tx) =>
    tx
      .select({ slug: schema.organisations.slug })
      .from(schema.organisations)
      .where(eq(schema.organisations.id, org.created.orgId)),
  );
  return row?.slug;
}
