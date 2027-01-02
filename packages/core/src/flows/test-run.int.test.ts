// Draft test runs and the Flows list figures against the real migrations and roles (FR-67, FR-68,
// FR-69, D-16, D-32, D-152).

import {
  closeDatabase,
  configureDatabase,
  type JobQueue,
  runMigrations,
  schema,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { blankFlowDraft, Conflict, type FlowDraft, Forbidden, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import type { FlowActor } from './access';
import { createFlow, publishFlow, saveFlowDraft } from './manage';
import { countActiveFlowRuns, getFlowActivity, listFlowRows, listFlowVersionRows } from './page';
import { type FlowTester, startFlowTestRun } from './test-run';

const { events, runs } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const NAME = 'Morgan West';

function recordingQueue(): JobQueue & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    async send(_tx, queue, data) {
      sent.push(`${queue}:${String(data.runId)}`);
      return String(sent.length);
    },
    async schedule(_tx, queue, data) {
      sent.push(`${queue}:${String(data.runId)}`);
      return String(sent.length);
    },
    async cancelQueued() {
      return 0;
    },
  };
}

function testerOf(created: SignUpCreated, role = 'owner'): FlowTester {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'human', id: created.userId, label: NAME },
    },
    role,
    user: { id: created.userId, name: NAME },
  };
}

function draftWith(emitName: string, event = 'guest.checkout.late_request'): FlowDraft {
  const draft = blankFlowDraft({ kind: 'event', name: event });
  return {
    ...draft,
    nodes: [
      ...draft.nodes,
      {
        id: 'n2',
        type: 'emit',
        name: emitName,
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [{ id: 'n1-n2-out', from: 'n1', to: 'n2', port: 'out' }],
  };
}

describe('flow test runs and list rows', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let ws: WorkspaceId;
  let actor: FlowActor;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    const result = await signUpOwner(
      signUpSchema.parse({
        name: NAME,
        email: 'owner@test-run.example',
        password: 'correct horse battery staple',
        organisationName: 'Acme Hotels',
      }),
      { hashPassword },
    );
    if (result.kind !== 'created') throw new Error('sign-up failed');
    acme = result;
    ws = acme.workspaceId;
    actor = testerOf(acme);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('runs the saved draft as test traffic and never the live version', async () => {
    const flow = await createFlow(actor, ws, { name: 'Late check-out', draft: draftWith('Ask') });
    const published = await publishFlow(actor, ws, flow.id, {
      expectedRevision: flow.draftRevision,
      note: 'First version',
    });
    const saved = await saveFlowDraft(actor, ws, flow.id, {
      expectedRevision: published.flow.draftRevision,
      draft: draftWith('Ask the guest'),
    });

    const queue = recordingQueue();
    const result = await startFlowTestRun(
      testerOf(acme),
      ws,
      flow.id,
      { expectedRevision: saved.draftRevision, data: { reservationId: 'AA-24811' } },
      { queue },
    );
    expect(result.accepted).toBe(true);
    expect(result.runId).toMatch(/^run_/);
    expect(queue.sent).toEqual([`run.start:${result.runId}`]);

    const stored = await withTenant(actor.tenant, async (tx) => ({
      runs: await tx
        .select()
        .from(runs)
        .where(eq(runs.flowId, flow.id as never)),
      event: (
        await tx
          .select()
          .from(events)
          .where(eq(events.id, result.eventId as never))
      )[0],
    }));
    expect(stored.runs).toHaveLength(1);
    const [run] = stored.runs;
    expect(run).toMatchObject({
      test: true,
      flowVersion: null,
      draftRevision: saved.draftRevision,
      status: 'queued',
      cursor: 'n1',
      idempotencyKey: null,
    });
    const snapshot = run?.snapshot as { nodes: { name: string }[] } | undefined;
    expect(snapshot?.nodes[1]?.name).toBe('Ask the guest');
    expect(stored.event).toMatchObject({ test: true, name: 'guest.checkout.late_request' });
    expect(stored.event?.source).toMatchObject({ kind: 'human', label: `${NAME} (test)` });

    // Test runs are left out of the list figures and of the runs in flight.
    const rows = await listFlowRows(actor, ws);
    const row = rows.flows.find((f) => f.id === flow.id);
    expect(row?.stats).toEqual({ runs24h: 0, active: 0, successRate: null });
    expect(row?.publishedByName).toBe(NAME);
    expect(await countActiveFlowRuns(actor, ws, flow.id)).toBe(0);

    const versions = await listFlowVersionRows(actor, ws, flow.id);
    expect(versions).toMatchObject([
      { version: 1, live: true, note: 'First version', publishedByName: NAME, runs: 0 },
    ]);
    // The builder's figures count test runs: recent runs and where runs are now (build-pages §3.4).
    const queued = await getFlowActivity(actor, ws, flow.id);
    expect(queued.stats).toEqual({ runs24h: 0, active: 0, successRate: null });
    expect(queued.recent).toMatchObject([{ id: result.runId, status: 'queued', test: true }]);
    expect(queued.traffic).toEqual({ n1: { executions: 0, failed: 0, here: 1 } });
    expect(queued.hotEdges).toEqual([]);
    await withTenant(actor.tenant, (tx) =>
      tx
        .update(runs)
        .set({ status: 'running', cursor: 'n2' })
        .where(eq(runs.id, result.runId as never)),
    );
    const running = await getFlowActivity(actor, ws, flow.id);
    expect(running.traffic).toEqual({ n2: { executions: 0, failed: 0, here: 1 } });
    // No step finished yet: the run is crossing the connection from the trigger.
    expect(running.hotEdges).toEqual([{ from: null, to: 'n2' }]);
  });

  it('refuses a stale revision, an unrunnable draft and a role without flows:write', async () => {
    const flow = await createFlow(actor, ws, {
      name: 'Broken',
      draft: blankFlowDraft({ kind: 'event', name: 'guest.message.received' }),
    });
    await expect(
      startFlowTestRun(testerOf(acme), ws, flow.id, { expectedRevision: 99, data: {} }),
    ).rejects.toBeInstanceOf(Conflict);
    await expect(
      startFlowTestRun(testerOf(acme, 'viewer'), ws, flow.id, {
        expectedRevision: flow.draftRevision,
        data: {},
      }),
    ).rejects.toBeInstanceOf(Forbidden);

    // A trigger without a name does not parse as a definition, so nothing can run.
    const broken = await saveFlowDraft(actor, ws, flow.id, {
      expectedRevision: flow.draftRevision,
      draft: { ...flow.draft, trigger: { kind: 'event', name: '' } },
    });
    await expect(
      startFlowTestRun(testerOf(acme), ws, flow.id, {
        expectedRevision: broken.draftRevision,
        data: {},
      }),
    ).rejects.toMatchObject({ code: 'validation_failed' });
  });

  it('simulates changes unless the person runs the test for real (ADR 0009)', async () => {
    const flow = await createFlow(actor, ws, { name: 'Effects', draft: draftWith('Tell') });
    const metaOf = async (effects?: 'simulate' | 'real') => {
      const result = await startFlowTestRun(
        testerOf(acme),
        ws,
        flow.id,
        { expectedRevision: flow.draftRevision, data: {}, ...(effects ? { effects } : {}) },
        { queue: recordingQueue() },
      );
      const [row] = await withTenant(actor.tenant, (tx) =>
        tx
          .select({ meta: events.meta, test: events.test })
          .from(events)
          .where(eq(events.id, result.eventId as never)),
      );
      return row;
    };
    expect(await metaOf()).toEqual({ meta: {}, test: true });
    expect(await metaOf('simulate')).toEqual({ meta: {}, test: true });
    expect(await metaOf('real')).toEqual({ meta: { testEffects: 'real' }, test: true });
  });
});
