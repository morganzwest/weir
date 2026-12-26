// Flow storage service against the real migrations and roles (FR-60, FR-65, FR-66, FR-68, FR-69,
// SEC-01, D-12, D-95, D-101, D-102).

import {
  closeDatabase,
  configureDatabase,
  flowTriggers,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  blankFlowDraft,
  Conflict,
  FLOW_STORAGE_COPY,
  type FlowDraft,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createContract } from '../contracts/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { setUpJevForTests } from '../test/jev';
import { type FlowActor, flowJsonHash } from './access';
import { listCallableFlows } from './callable';
import {
  createFlow,
  deleteFlow,
  duplicateFlow,
  pauseFlow,
  publishFlow,
  restoreFlowVersion,
  resumeFlow,
  saveFlowDraft,
} from './manage';
import { getFlow, getFlowVersion, listFlows, listFlowVersions } from './query';
import { newSampleFlowRefs, sampleFlowsFor } from './sample-flows';
import { seedSampleFlows } from './seed';
import { validateFlowDraft } from './validate';

const { ledgerEntries } = schema;

const hashPassword = async (password: string) => `test-hash:${password.length}`;
const ACTOR_LABEL = 'Morgan West';

let counter = 0;
async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: ACTOR_LABEL,
      email: `owner${counter}@flows.example`,
      password: 'correct horse battery staple',
      organisationName,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): FlowActor {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: ACTOR_LABEL },
    },
    role,
  };
}

const tenantOf = (created: SignUpCreated): TenantCtx => actorOf(created).tenant;

/** A publishable two-step draft: event trigger then an emit. */
function validDraft(event = 'guest.checkout.late_request'): FlowDraft {
  const draft = blankFlowDraft({ kind: 'event', name: event });
  return {
    ...draft,
    nodes: [
      ...draft.nodes,
      {
        id: 'n2',
        type: 'emit',
        name: 'Ask for a reply',
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: { reservationId: '{{ event.data.id }}' } },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

async function ledgerOf(created: SignUpCreated, flowId: string) {
  const rows = await withTenant(tenantOf(created), (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        subject: ledgerEntries.subject,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, created.workspaceId))
      .orderBy(ledgerEntries.seq),
  );
  return rows.filter((row) => row.subject.id === flowId);
}

async function triggerRow(created: SignUpCreated, flowId: string) {
  const rows = await withTenant(tenantOf(created), (tx) =>
    tx
      .select()
      .from(flowTriggers)
      .where(eq(flowTriggers.flowId, flowId as never)),
  );
  return rows[0] ?? null;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected the call to fail.');
}

describe('flow service', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;
  let ws: WorkspaceId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
    ws = acme.workspaceId;
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('createFlow', () => {
    it('creates a draft at revision 1 with nothing published', async () => {
      const flow = await createFlow(actorOf(acme), ws, {
        name: '  Late check-out request ',
        description: 'Mirror of early check-in.',
        draft: validDraft(),
      });
      expect(flow).toMatchObject({
        workspaceId: ws,
        name: 'Late check-out request',
        description: 'Mirror of early check-in.',
        status: 'draft',
        currentVersion: null,
        draftRevision: 1,
        definitionHash: null,
        hasUnpublishedChanges: true,
        trigger: { kind: 'event', name: 'guest.checkout.late_request' },
        createdBy: acme.userId,
        publishedBy: null,
      });
      expect(flow.draftHash).toBe(flowJsonHash(validDraft()));
      expect(flow.id).toMatch(/^flw_/);
      expect(await triggerRow(acme, flow.id)).toBeNull();
      // Creating a draft is not audited; publishing is.
      expect(await ledgerOf(acme, flow.id)).toEqual([]);
    });

    it('refuses roles without flows:write, foreign workspaces and bad input', async () => {
      for (const role of ['viewer', 'approver']) {
        expect(
          await rejection(
            createFlow(actorOf(acme, role), ws, { name: 'Nope', draft: validDraft() }),
          ),
        ).toBeInstanceOf(Forbidden);
      }
      expect(
        await rejection(
          createFlow(actorOf(acme), bravo.workspaceId, { name: 'X flow', draft: validDraft() }),
        ),
      ).toBeInstanceOf(NotFound);
      const bad = await rejection(
        createFlow(actorOf(acme), ws, { name: 'ab', draft: validDraft() }),
      );
      expect(bad).toBeInstanceOf(ValidationFailed);
      expect((bad as ValidationFailed).issues).toEqual([
        { path: 'name', message: FLOW_STORAGE_COPY.nameShort },
      ]);
    });
  });

  describe('saveFlowDraft', () => {
    it('bumps the revision and refuses a save based on an older one (FR-65)', async () => {
      const flow = await createFlow(actorOf(acme, 'builder'), ws, {
        name: 'Draft concurrency',
        draft: validDraft(),
      });
      const draft = { ...validDraft(), settings: { ...validDraft().settings, retries: 5 } };
      const saved = await saveFlowDraft(actorOf(acme, 'builder'), ws, flow.id, {
        expectedRevision: 1,
        draft,
        name: 'Draft concurrency renamed',
      });
      expect(saved).toMatchObject({ draftRevision: 2, name: 'Draft concurrency renamed' });
      expect(saved.draft.settings.retries).toBe(5);
      expect(saved.draftHash).toBe(flowJsonHash(draft));

      const stale = await rejection(
        saveFlowDraft(actorOf(acme), ws, flow.id, { expectedRevision: 1, draft: validDraft() }),
      );
      expect(stale).toBeInstanceOf(Conflict);
      expect((stale as Conflict).detail).toBe(FLOW_STORAGE_COPY.draftConflict);
      expect((await getFlow(actorOf(acme, 'viewer'), ws, flow.id)).draftRevision).toBe(2);
    });

    it('keeps half-finished steps but refuses a broken draft structure', async () => {
      const flow = await createFlow(actorOf(acme), ws, { name: 'Half done', draft: validDraft() });
      const halfDone = {
        ...validDraft(),
        nodes: [
          ...validDraft().nodes,
          { id: 'n3', type: 'condition', name: 'Condition', x: 0, y: 0, cfg: { stepNodeId: '' } },
        ],
      } satisfies FlowDraft;
      const saved = await saveFlowDraft(actorOf(acme), ws, flow.id, {
        expectedRevision: 1,
        draft: halfDone,
      });
      expect(saved.draft.nodes).toHaveLength(3);
      const broken = {
        ...validDraft(),
        edges: [{ id: 'x', from: 'n1', to: 'n9', port: 'out' as const }],
      };
      const error = await rejection(
        saveFlowDraft(actorOf(acme), ws, flow.id, { expectedRevision: 2, draft: broken }),
      );
      expect(error).toBeInstanceOf(ValidationFailed);
      expect((error as ValidationFailed).issues[0]?.path).toBe('draft.edges.0');
      expect(
        await rejection(
          saveFlowDraft(actorOf(acme), ws, 'flw_not_an_id', {
            expectedRevision: 2,
            draft: halfDone,
          }),
        ),
      ).toBeInstanceOf(NotFound);
    });
  });

  describe('publishFlow', () => {
    it('publishes v1, activates the flow, indexes its trigger and writes flow.published', async () => {
      const flow = await createFlow(actorOf(acme), ws, { name: 'Publish me', draft: validDraft() });
      const { flow: live, version } = await publishFlow(actorOf(acme, 'builder'), ws, flow.id, {
        expectedRevision: 1,
        note: 'First version',
      });
      const hash = flowJsonHash(validDraft());
      expect(version).toMatchObject({
        flowId: flow.id,
        version: 1,
        note: 'First version',
        live: true,
      });
      expect(version.definitionHash).toBe(hash);
      expect(live).toMatchObject({
        status: 'active',
        currentVersion: 1,
        definitionHash: hash,
        hasUnpublishedChanges: false,
        draftRevision: 1,
        publishedBy: acme.userId,
      });
      expect(await triggerRow(acme, flow.id)).toMatchObject({
        version: 1,
        kind: 'event',
        name: 'guest.checkout.late_request',
        contractId: null,
        cron: null,
        filter: null,
      });
      expect(await ledgerOf(acme, flow.id)).toEqual([
        {
          type: 'flow.published',
          summary: 'Publish me v1 published',
          subject: { kind: 'flow', id: flow.id },
          payload: { version: 1, nodes: 2, definitionHash: hash, note: 'First version' },
        },
      ]);
    });

    it('increments the version on every publish and keeps earlier versions (FR-66 accept)', async () => {
      const actor = actorOf(acme);
      const flow = await createFlow(actor, ws, { name: 'Versioned flow', draft: validDraft() });
      await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });

      const again = await rejection(
        publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'Same again' }),
      );
      expect(again).toBeInstanceOf(Conflict);
      expect((again as Conflict).detail).toBe(FLOW_STORAGE_COPY.nothingToPublish(1));

      const base = validDraft();
      const trigger = {
        kind: 'event' as const,
        name: 'guest.checkout.late_request',
        filter: 'event.data.vip == true',
      };
      const changed: FlowDraft = {
        ...base,
        trigger,
        nodes: base.nodes.map((n) => (n.type === 'trigger' ? { ...n, cfg: { ...trigger } } : n)),
      };
      const saved = await saveFlowDraft(actor, ws, flow.id, {
        expectedRevision: 1,
        draft: changed,
      });
      expect(saved.hasUnpublishedChanges).toBe(true);
      const { flow: v2, version } = await publishFlow(actor, ws, flow.id, {
        expectedRevision: 2,
        note: 'Only VIP guests',
      });
      expect(version.version).toBe(2);
      expect(v2.currentVersion).toBe(2);
      expect((await triggerRow(acme, flow.id))?.filter).toBe('event.data.vip == true');

      const entries = await ledgerOf(acme, flow.id);
      expect(entries.map((e) => [e.type, e.summary, e.payload.version])).toEqual([
        ['flow.published', 'Versioned flow v1 published', 1],
        ['flow.published', 'Versioned flow v2 published', 2],
      ]);
      const history = await listFlowVersions(actorOf(acme, 'viewer'), ws, flow.id);
      expect(history.map((v) => [v.version, v.note, v.live])).toEqual([
        [2, 'Only VIP guests', true],
        [1, 'First version', false],
      ]);
      const v1 = await getFlowVersion(actorOf(acme, 'viewer'), ws, flow.id, 1);
      expect(v1.definition.trigger).toEqual({ kind: 'event', name: 'guest.checkout.late_request' });
      expect(await rejection(getFlowVersion(actorOf(acme), ws, flow.id, 3))).toBeInstanceOf(
        NotFound,
      );
    });

    it('stores the normalised definition and makes it the draft (D-11, D-101)', async () => {
      const draft = validDraft();
      draft.nodes.splice(1, 0, {
        id: 'n3',
        type: 'delay',
        name: 'Wait a bit',
        x: 400,
        y: 100,
        cfg: { duration: '15m' },
      });
      draft.edges = [
        { id: 'n1-n3-out', from: 'n1', to: 'n3', port: 'out' },
        { id: 'n3-n2-out', from: 'n3', to: 'n2', port: 'out' },
      ];
      const flow = await createFlow(actorOf(acme), ws, { name: 'Normalised', draft });
      const { flow: live } = await publishFlow(actorOf(acme), ws, flow.id, {
        expectedRevision: 1,
        note: 'Short delay',
      });
      const delay = live.draft.nodes.find((n) => n.id === 'n3');
      expect(delay?.cfg).toEqual({ duration: 'PT15M' });
      expect(live).toMatchObject({ draftRevision: 2, hasUnpublishedChanges: false });
      const stored = await getFlowVersion(actorOf(acme), ws, flow.id, 1);
      expect(stored.definition.nodes.find((n) => n.id === 'n3')?.cfg).toEqual({
        duration: 'PT15M',
      });
    });

    it('publishes without a change note (D-352)', async () => {
      const actor = actorOf(acme);
      const flow = await createFlow(actor, ws, { name: 'No note', draft: validDraft() });
      const { version } = await publishFlow(actor, ws, flow.id, { expectedRevision: 1 });
      expect(version).toMatchObject({ version: 1, note: '', live: true });
    });

    it('refuses an invalid draft, a stale revision, a long note and roles without publish', async () => {
      const broken = blankFlowDraft({ kind: 'event', name: 'guest.checkout.late_request' });
      const flow = await createFlow(actorOf(acme), ws, { name: 'Not ready', draft: broken });
      const invalid = await rejection(
        publishFlow(actorOf(acme), ws, flow.id, { expectedRevision: 1, note: 'Try it' }),
      );
      expect(invalid).toBeInstanceOf(ValidationFailed);
      expect((invalid as ValidationFailed).detail).toBe(FLOW_STORAGE_COPY.publishInvalid);
      expect((invalid as ValidationFailed).issues).toContainEqual({
        path: 'nodes.0',
        message: 'Connect the trigger to the first step.',
      });
      expect(
        await rejection(
          publishFlow(actorOf(acme), ws, flow.id, { expectedRevision: 2, note: 'Hi there' }),
        ),
      ).toBeInstanceOf(Conflict);
      expect(
        await rejection(
          publishFlow(actorOf(acme), ws, flow.id, { expectedRevision: 1, note: 'x'.repeat(501) }),
        ),
      ).toBeInstanceOf(ValidationFailed);
      for (const role of ['viewer', 'approver']) {
        expect(
          await rejection(
            publishFlow(actorOf(acme, role), ws, flow.id, { expectedRevision: 1, note: 'Nope' }),
          ),
        ).toBeInstanceOf(Forbidden);
      }
      expect(await ledgerOf(acme, flow.id)).toEqual([]);
      expect((await getFlow(actorOf(acme), ws, flow.id)).status).toBe('draft');
    });

    it('keeps a paused flow paused when a new version is published', async () => {
      const actor = actorOf(acme);
      const flow = await createFlow(actor, ws, { name: 'Paused publish', draft: validDraft() });
      await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });
      await pauseFlow(actor, ws, flow.id);
      await saveFlowDraft(actor, ws, flow.id, {
        expectedRevision: 1,
        draft: { ...validDraft(), settings: { ...validDraft().settings, concurrency: 2 } },
      });
      const { flow: v2 } = await publishFlow(actor, ws, flow.id, {
        expectedRevision: 2,
        note: 'Lower concurrency',
      });
      expect(v2).toMatchObject({ status: 'paused', currentVersion: 2 });
    });
  });

  describe('concurrent editors', () => {
    it('lets exactly one of two simultaneous saves or publishes win (FR-65, FR-66)', async () => {
      const actor = actorOf(acme);
      const flow = await createFlow(actor, ws, { name: 'Raced', draft: validDraft() });
      const saves = await Promise.allSettled([
        saveFlowDraft(actor, ws, flow.id, { expectedRevision: 1, draft: validDraft('a.one') }),
        saveFlowDraft(actor, ws, flow.id, { expectedRevision: 1, draft: validDraft('a.two') }),
      ]);
      expect(saves.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = saves.find((r) => r.status === 'rejected');
      expect(lost?.status === 'rejected' && lost.reason).toBeInstanceOf(Conflict);

      const publishes = await Promise.allSettled([
        publishFlow(actor, ws, flow.id, { expectedRevision: 2, note: 'From tab one' }),
        publishFlow(actor, ws, flow.id, { expectedRevision: 2, note: 'From tab two' }),
      ]);
      expect(publishes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await listFlowVersions(actor, ws, flow.id)).toHaveLength(1);
      expect(await ledgerOf(acme, flow.id)).toHaveLength(1);
    });
  });

  describe('restoreFlowVersion', () => {
    it('copies an older version into the draft for republishing (FR-68)', async () => {
      const actor = actorOf(acme);
      const flow = await createFlow(actor, ws, { name: 'Restorable', draft: validDraft() });
      await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });
      const second = { ...validDraft(), settings: { ...validDraft().settings, retries: 1 } };
      await saveFlowDraft(actor, ws, flow.id, { expectedRevision: 1, draft: second });
      await publishFlow(actor, ws, flow.id, { expectedRevision: 2, note: 'Fewer retries' });

      const restored = await restoreFlowVersion(actor, ws, flow.id, {
        expectedRevision: 2,
        version: 1,
      });
      expect(restored).toMatchObject({
        currentVersion: 2,
        draftRevision: 3,
        hasUnpublishedChanges: true,
      });
      expect(restored.draft.settings.retries).toBe(3);
      const { version } = await publishFlow(actor, ws, flow.id, {
        expectedRevision: 3,
        note: 'Back to three retries',
      });
      expect(version.version).toBe(3);
      expect(
        await rejection(
          restoreFlowVersion(actor, ws, flow.id, { expectedRevision: 3, version: 9 }),
        ),
      ).toBeInstanceOf(NotFound);
      expect(
        await rejection(
          restoreFlowVersion(actor, ws, flow.id, { expectedRevision: 1, version: 1 }),
        ),
      ).toBeInstanceOf(Conflict);
    });
  });

  describe('validation at publish (FR-64, FR-34, D-145)', () => {
    it('refuses a high-risk contract flow with a side effect before approval, and an unknown agent', async () => {
      const actor = actorOf(acme);
      const refund = await createContract(actor, ws, {
        name: 'billing.refund.validate',
        title: 'Request a refund',
        risk: 'high',
        fields: [{ name: 'reservationId', type: 'string', required: true }],
      });
      const blank = blankFlowDraft({
        kind: 'contract',
        name: refund.name,
        contractId: refund.id,
      });
      const draft: FlowDraft = {
        ...blank,
        nodes: [
          ...blank.nodes,
          {
            id: 'n2',
            type: 'agent',
            name: 'Assess',
            x: 400,
            y: 180,
            cfg: {
              agentId: 'ag_01jf8z3k5m6n7p8q9r0s1t2v00',
              instruction: 'Recommend.',
              decisions: ['full', 'decline'],
            },
          },
          {
            id: 'n3',
            type: 'emit',
            name: 'Tell finance',
            x: 400,
            y: 320,
            cfg: { event: 'finance.refund.raised', data: { id: '{{ event.data.reservationId }}' } },
          },
        ],
        edges: [
          { id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' },
          { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' },
        ],
      };
      const flow = await createFlow(actor, ws, { name: 'Refund without approval', draft });

      const live = await validateFlowDraft(actor, ws, draft);
      expect(live.errors.map((i) => [i.code, i.nodeId])).toEqual([
        ['approval_required', 'n3'],
        ['agent_not_found', 'n2'],
      ]);

      const refused = await rejection(
        publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'Try it' }),
      );
      expect(refused).toBeInstanceOf(ValidationFailed);
      expect((refused as ValidationFailed).detail).toBe(FLOW_STORAGE_COPY.publishInvalid);
      expect((refused as ValidationFailed).issues).toEqual([
        {
          path: 'nodes.2',
          message: 'billing.refund.validate is high risk: add an approval before Tell finance.',
        },
        {
          path: 'nodes.1.cfg.agentId',
          message: 'The agent for this step no longer exists. Choose another agent.',
        },
      ]);
      expect(await triggerRow(acme, flow.id)).toBeNull();
      expect(await rejection(validateFlowDraft(actorOf(acme, 'viewer'), ws, draft))).toBeInstanceOf(
        Forbidden,
      );
    });
  });

  describe('Jev decision steps (D-309)', () => {
    it('refuses to publish a Jev decision step until Jev is set up with a key', async () => {
      const org = await signUp('Jev Flows');
      const actor = actorOf(org);
      const base = validDraft();
      const draft = {
        ...base,
        nodes: [
          ...base.nodes,
          {
            id: 'n9',
            type: 'jev',
            name: 'Ask Jev',
            x: 400,
            y: 320,
            cfg: {
              state: '{{ event.data }}',
              questions: [{ name: 'is_urgent', type: 'noul', instructions: 'Is this urgent?' }],
              router: { question: 'is_urgent', atLeast: 0.6 },
            },
          },
        ],
        edges: [...base.edges, { id: 'n2-n9-out', from: 'n2', to: 'n9', port: 'out' }],
      } as FlowDraft;
      const before = await validateFlowDraft(actor, org.workspaceId, draft);
      expect(before.errors.map((i) => [i.code, i.nodeId])).toEqual([['jev_not_set_up', 'n9']]);
      await setUpJevForTests({ tenant: tenantOf(org), role: 'owner' } as never);
      const after = await validateFlowDraft(actor, org.workspaceId, draft);
      expect(after.errors).toEqual([]);
    });
  });

  describe('flows that run flows (D-244, D-245, D-248)', () => {
    it('publishes a "Called by a flow" flow and checks the steps that call it', async () => {
      const actor = actorOf(acme, 'builder');
      const ws = acme.workspaceId;
      const calledDraft: FlowDraft = {
        ...blankFlowDraft({
          kind: 'flow',
          name: 'flow.unit_check',
          fields: [
            { name: 'unitId', type: 'string', required: true, description: 'The unit' },
            { name: 'nights', type: 'number', required: false, description: '' },
          ],
        }),
      };
      calledDraft.nodes = [
        ...calledDraft.nodes,
        {
          id: 'n2',
          type: 'code',
          name: 'Check it',
          x: 400,
          y: 180,
          cfg: { source: 'export default async () => ({ ok: true });' },
        },
      ];
      calledDraft.edges = [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }];
      const called = await createFlow(actor, ws, { name: 'Unit check', draft: calledDraft });
      await publishFlow(actor, ws, called.id, { expectedRevision: 1, note: 'First version' });
      expect(await triggerRow(acme, called.id)).toMatchObject({
        kind: 'flow',
        name: 'flow.unit_check',
      });

      const targets = await listCallableFlows(actorOf(acme, 'viewer'), ws);
      const target = targets.find((t) => t.id === called.id);
      expect(target).toMatchObject({
        name: 'Unit check',
        published: true,
        triggerKind: 'flow',
        triggerName: 'flow.unit_check',
      });
      expect(target?.fields?.map((f) => [f.name, f.required])).toEqual([
        ['unitId', true],
        ['nights', false],
      ]);

      const caller = await createFlow(actor, ws, { name: 'Nightly checks', draft: validDraft() });
      const calling = (cfg: Record<string, unknown>): FlowDraft => {
        const base = validDraft();
        return {
          ...base,
          nodes: [
            ...base.nodes,
            { id: 'n3', type: 'subflow', name: 'Check the unit', x: 400, y: 320, cfg },
          ],
          edges: [...base.edges, { id: 'n2-n3-out', from: 'n2', to: 'n3', port: 'out' }],
        };
      };
      const ok = await validateFlowDraft(
        actor,
        ws,
        calling({ flowId: called.id, input: { unitId: '{{ event.data.id }}' } }),
        caller.id,
      );
      expect(ok.errors).toEqual([]);
      const missing = await validateFlowDraft(
        actor,
        ws,
        calling({ flowId: called.id, input: { room: '{{ event.data.id }}' } }),
        caller.id,
      );
      expect(missing.errors.map((i) => i.code)).toEqual([
        'call_input_missing',
        'call_input_unknown',
      ]);
      const self = await validateFlowDraft(actor, ws, calling({ flowId: caller.id }), caller.id);
      expect(self.errors.map((i) => i.code)).toEqual(['call_self']);
      // The draft's own flow must be a flow of this workspace (tenant isolation).
      expect(
        await rejection(validateFlowDraft(actor, ws, calling({ flowId: caller.id }), newId('flw'))),
      ).toBeInstanceOf(NotFound);
      // A flow started by events cannot be called.
      const notCallable = await validateFlowDraft(
        actor,
        ws,
        calling({ flowId: caller.id }),
        called.id,
      );
      expect(notCallable.errors.map((i) => i.code)).toEqual(['call_not_callable']);
    });
  });

  describe('pause and resume', () => {
    it('pauses and resumes a published flow and writes the ledger (FR-69)', async () => {
      const actor = actorOf(acme, 'builder');
      const flow = await createFlow(actor, ws, { name: 'Pausable', draft: validDraft() });
      expect(await rejection(pauseFlow(actor, ws, flow.id))).toBeInstanceOf(Conflict);
      await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });

      expect((await pauseFlow(actor, ws, flow.id)).status).toBe('paused');
      expect(await rejection(pauseFlow(actor, ws, flow.id))).toBeInstanceOf(Conflict);
      // The routing row stays; the router skips flows that are not active.
      expect(await triggerRow(acme, flow.id)).not.toBeNull();
      expect((await resumeFlow(actor, ws, flow.id)).status).toBe('active');
      expect(await rejection(resumeFlow(actor, ws, flow.id))).toBeInstanceOf(Conflict);
      expect(await rejection(pauseFlow(actorOf(acme, 'viewer'), ws, flow.id))).toBeInstanceOf(
        Forbidden,
      );

      const entries = await ledgerOf(acme, flow.id);
      expect(entries.slice(1).map((e) => [e.type, e.summary, e.payload])).toEqual([
        ['flow.paused', 'Pausable paused', { version: 1 }],
        ['flow.resumed', 'Pausable resumed', { version: 1 }],
      ]);
    });
  });

  describe('duplicateFlow', () => {
    it('copies the draft as a new unpublished flow', async () => {
      const actor = actorOf(acme);
      const source = await createFlow(actor, ws, {
        name: 'x'.repeat(100),
        description: 'Long name',
        draft: validDraft(),
      });
      await publishFlow(actor, ws, source.id, { expectedRevision: 1, note: 'First version' });
      const copy = await duplicateFlow(actor, ws, source.id);
      expect(copy).toMatchObject({
        name: `${'x'.repeat(93)} (copy)`,
        description: 'Long name',
        status: 'draft',
        currentVersion: null,
        draftRevision: 1,
        hasUnpublishedChanges: true,
      });
      expect(copy.id).not.toBe(source.id);
      expect(copy.draft).toEqual(source.draft);
      expect(await listFlowVersions(actor, ws, copy.id)).toEqual([]);
    });
  });

  describe('deleteFlow', () => {
    it('needs the typed name, then hides the flow but keeps its versions (D-12)', async () => {
      const actor = actorOf(acme);
      const flow = await createFlow(actor, ws, { name: 'Delete me', draft: validDraft() });
      await publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'First version' });

      const wrong = await rejection(deleteFlow(actor, ws, flow.id, { confirmName: 'delete me' }));
      expect(wrong).toBeInstanceOf(ValidationFailed);
      expect(
        await rejection(
          deleteFlow(actorOf(acme, 'viewer'), ws, flow.id, { confirmName: 'Delete me' }),
        ),
      ).toBeInstanceOf(Forbidden);

      await deleteFlow(
        actor,
        ws,
        flow.id,
        { confirmName: 'Delete me' },
        {
          now: () => new Date('2026-12-05T10:00:00.000Z'),
        },
      );
      expect(await rejection(getFlow(actor, ws, flow.id))).toBeInstanceOf(NotFound);
      expect((await listFlows(actor, ws)).flows.map((f) => f.id)).not.toContain(flow.id);
      expect(await triggerRow(acme, flow.id)).toBeNull();
      expect((await getFlowVersion(actor, ws, flow.id, 1)).version).toBe(1);
      for (const call of [
        () => saveFlowDraft(actor, ws, flow.id, { expectedRevision: 1, draft: validDraft() }),
        () => publishFlow(actor, ws, flow.id, { expectedRevision: 1, note: 'Revive' }),
        () => pauseFlow(actor, ws, flow.id),
        () => duplicateFlow(actor, ws, flow.id),
        () => deleteFlow(actor, ws, flow.id, { confirmName: 'Delete me' }),
      ]) {
        expect(await rejection(call())).toBeInstanceOf(NotFound);
      }
      const entries = await ledgerOf(acme, flow.id);
      expect(entries.at(-1)).toEqual({
        type: 'flow.deleted',
        summary: 'Delete me deleted',
        subject: { kind: 'flow', id: flow.id },
        payload: { version: 1 },
      });
      const [stored] = await withTenant(tenantOf(acme), (tx) =>
        tx
          .select({ deletedAt: schema.flows.deletedAt, deletedBy: schema.flows.deletedBy })
          .from(schema.flows)
          .where(eq(schema.flows.id, flow.id as never)),
      );
      expect(stored).toEqual({ deletedAt: '2026-12-05T10:00:00.000Z', deletedBy: acme.userId });
    });
  });

  describe('listFlows', () => {
    it('lists flows with counts, a status filter and search', async () => {
      const org = await signUp('Listing Ltd');
      const actor = actorOf(org);
      const lws = org.workspaceId;
      const a = await createFlow(actor, lws, {
        name: 'Guest reply',
        description: 'Writes to a guest',
        draft: validDraft('guest.message.received'),
      });
      await publishFlow(actor, lws, a.id, { expectedRevision: 1, note: 'First version' });
      const b = await createFlow(actor, lws, { name: 'Refund 100%', draft: validDraft() });
      await publishFlow(actor, lws, b.id, { expectedRevision: 1, note: 'First version' });
      await pauseFlow(actor, lws, b.id);
      const c = await createFlow(actor, lws, { name: 'Late check-out', draft: validDraft() });

      const all = await listFlows(actorOf(org, 'viewer'), lws);
      expect(all.counts).toEqual({ all: 3, active: 1, paused: 1, draft: 1 });
      expect(all.flows.map((f) => f.id)).toEqual([c.id, b.id, a.id]);
      expect(all.flows.find((f) => f.id === a.id)).toMatchObject({
        status: 'active',
        currentVersion: 1,
        trigger: { kind: 'event', name: 'guest.message.received' },
        hasUnpublishedChanges: false,
        publishedBy: org.userId,
      });

      expect((await listFlows(actor, lws, { status: 'paused' })).flows.map((f) => f.id)).toEqual([
        b.id,
      ]);
      const byTrigger = await listFlows(actor, lws, { search: 'MESSAGE.received' });
      expect(byTrigger.flows.map((f) => f.id)).toEqual([a.id]);
      expect(byTrigger.counts).toEqual({ all: 1, active: 1, paused: 0, draft: 0 });
      expect((await listFlows(actor, lws, { search: 'to a guest' })).flows).toHaveLength(1);
      // LIKE wildcards are literal.
      expect((await listFlows(actor, lws, { search: '100%' })).flows.map((f) => f.id)).toEqual([
        b.id,
      ]);
      // Unescaped, `k_o` would match "check-out".
      expect((await listFlows(actor, lws, { search: 'k_o' })).flows).toEqual([]);
    });
  });

  describe('tenant isolation', () => {
    it('never shows or changes one tenant’s flows from another (SEC-01)', async () => {
      const own = await createFlow(actorOf(acme), ws, { name: 'Acme only', draft: validDraft() });
      await publishFlow(actorOf(acme), ws, own.id, { expectedRevision: 1, note: 'First version' });
      const other = actorOf(bravo);
      const bws = bravo.workspaceId;

      expect((await listFlows(other, bws)).flows.map((f) => f.id)).not.toContain(own.id);
      for (const call of [
        () => getFlow(other, bws, own.id),
        () => listFlowVersions(other, bws, own.id),
        () => getFlowVersion(other, bws, own.id, 1),
        () => saveFlowDraft(other, bws, own.id, { expectedRevision: 1, draft: validDraft() }),
        () => publishFlow(other, bws, own.id, { expectedRevision: 1, note: 'Hijack' }),
        () => restoreFlowVersion(other, bws, own.id, { expectedRevision: 1, version: 1 }),
        () => pauseFlow(other, bws, own.id),
        () => duplicateFlow(other, bws, own.id),
        () => deleteFlow(other, bws, own.id, { confirmName: 'Acme only' }),
        // Naming the other tenant's workspace is refused before any query.
        () => getFlow(other, ws, own.id),
      ]) {
        expect(await rejection(call())).toBeInstanceOf(NotFound);
      }
      // A forged context that names Acme's workspace under Bravo's organisation sees nothing.
      const forged: FlowActor = {
        tenant: { ...tenantOf(bravo), workspaceIds: [ws] },
        role: 'owner',
      };
      expect(await rejection(getFlow(forged, ws, own.id))).toBeInstanceOf(NotFound);
      expect((await listFlows(forged, ws)).flows).toEqual([]);

      const stillThere = await getFlow(actorOf(acme), ws, own.id);
      expect(stillThere).toMatchObject({ status: 'active', currentVersion: 1, draftRevision: 1 });
      expect(await triggerRow(bravo, own.id)).toBeNull();
    });
  });

  describe('seedSampleFlows', () => {
    it('stores the prototype flows, publishes the valid active ones and can run twice (D-102, D-145)', async () => {
      const org = await signUp('Northquay Group');
      const actor = actorOf(org);
      // Placeholder references: no agent, contract or knowledge source exists, so every sample
      // that uses one fails publish validation and stays a draft instead of failing the seed.
      const refs = newSampleFlowRefs();
      const seeded = await seedSampleFlows(actor, org.workspaceId, 'arvel', refs);
      expect(seeded.map((s) => [s.key, s.version, s.created])).toEqual([
        ['f_checkin', null, true],
        ['f_maint', null, true],
        ['f_dispatch', null, true],
        ['f_reply', null, true],
        ['f_refund', null, true],
        ['f_welcome', 1, true],
        ['f_late', null, true],
      ]);
      const list = await listFlows(actor, org.workspaceId);
      expect(list.counts).toEqual({ all: 7, active: 1, paused: 0, draft: 6 });

      const welcome = seeded[5];
      if (!welcome) throw new Error('missing f_welcome');
      const version = await getFlowVersion(actor, org.workspaceId, welcome.flowId, 1);
      const sample = sampleFlowsFor('arvel', refs)[5];
      expect(version.definition).toEqual(sample?.definition);
      expect(await triggerRow(org, welcome.flowId)).toMatchObject({
        kind: 'webhook',
        name: 'pms.booking.created',
      });

      const again = await seedSampleFlows(actor, org.workspaceId, 'arvel', refs);
      expect(again.every((s) => !s.created)).toBe(true);
      expect(again.map((s) => s.flowId)).toEqual(seeded.map((s) => s.flowId));
      expect((await listFlows(actor, org.workspaceId)).counts.all).toBe(7);
      expect((await verify(tenantOf(org), org.workspaceId, { record: false })).ok).toBe(true);
    });
  });

  it('never puts the person in a ledger summary (D-95) and keeps the chain valid', async () => {
    const rows = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({ type: ledgerEntries.type, summary: ledgerEntries.summary })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.workspaceId, ws)),
    );
    const flowEntries = rows.filter((r) => r.type.startsWith('flow.'));
    expect(flowEntries.length).toBeGreaterThan(5);
    for (const row of flowEntries) expect(row.summary).not.toContain(ACTOR_LABEL);
    expect((await verify(tenantOf(acme), ws, { record: false })).ok).toBe(true);
  });
});
