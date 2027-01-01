// Retention end to end against the real migrations and roles, driven by a fake clock (BUILD_PLAN
// T6.3, SPEC FR-96, D-34, D-151). A guest's event goes through gateway.publish(); its run has
// steps, a decided approval, an agent turn, a web chat message and a notification. Accept: past
// transcript days the conversation text is gone and payloads are not; past payload days payloads
// and ledger payloads are scrubbed (reason `retention`) and the ledger still verifies; legal hold
// stops everything; each sweep that changed rows writes one `retention.swept` with counts only.

import {
  closeDatabase,
  configureDatabase,
  type EventId,
  type JobQueue,
  newId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import {
  blankFlowDraft,
  Conflict,
  type FlowDraft,
  Forbidden,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideApproval } from '../approvals/decide';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { verifyLedgerIntegrity } from '../ledger/verify';
import { DAY_MS, getRetention, sweepRetention, updateRetention } from './retention';

const {
  agents,
  agentTurns,
  approvals,
  conversationHandoffs,
  conversationMessages,
  events,
  ledgerEntries,
  notifications,
  retentionState,
  runs,
  steps,
  subjectKeys,
} = schema;

const EVENT = 'guest.checkin.requested';
const GUEST = {
  guestName: 'Amelia Hart',
  email: 'amelia.hart@example.com',
  reservationId: 'AA-24811',
  message: 'Could I check in at noon?',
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

const quietQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

interface Setup {
  created: SignUpCreated;
  ws: WorkspaceId;
  tenant: TenantCtx;
}

async function setup(): Promise<Setup> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@retention.example`,
      password: 'correct horse battery staple',
      organisationName: `Retention ${counter}`,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  const tenant: TenantCtx = {
    orgId: result.orgId,
    workspaceIds: [result.workspaceId],
    userId: result.userId,
    actor: { kind: 'user', id: result.userId, label: 'Morgan West' },
  };
  const actor = { tenant, role: 'owner' };
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  const draft: FlowDraft = {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'ok',
        type: 'approval',
        name: 'Front desk approval',
        x: 400,
        y: 180,
        cfg: { title: 'Early check-in', role: 'approver', sla: 'PT4H' },
      },
      {
        id: 'tell',
        type: 'emit',
        name: 'Tell guest',
        x: 700,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [
      { id: 'n1-ok-out', from: 'n1', to: 'ok', port: 'out' },
      { id: 'ok-tell-approved', from: 'ok', to: 'tell', port: 'approved' },
    ],
  };
  const flow = await createFlow(actor, result.workspaceId, { name: 'Early check-in', draft });
  await publishFlow(actor, result.workspaceId, flow.id, { expectedRevision: 1, note: 'First' });
  return { created: result, ws: result.workspaceId, tenant };
}

interface GuestRun {
  runId: RunId;
  stepId: string;
  approvalId: string;
}

/**
 * A guest event with a run, steps, an approval, a turn, a message and a notification. By default
 * the approval is decided and the run has completed; `{ active: true }` leaves the run waiting on
 * a pending approval (finish it with finishRun()).
 */
async function guestRun(s: Setup, options: { active?: boolean } = {}): Promise<GuestRun> {
  const now = new Date();
  const conversationId = `conv_${newId('msg').slice(-12)}`;
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name: EVENT,
      data: { ...GUEST },
      source: { kind: 'human', id: s.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: s.created.userId },
      meta: { conversationId },
    },
    { clock: { now: () => now }, router: createFlowRouter({ queue: quietQueue }) },
  );
  const runId = result.routed.runIds[0] as RunId | undefined;
  if (!runId) throw new Error('no run');
  const eventId = result.event.id as EventId;
  const stepId = newId('stp');
  const approvalId = newId('apr');
  const agentId = newId('ag');
  const turnId = newId('turn');
  const when = now.toISOString();
  await withTenant(s.tenant, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (!run) throw new Error('run not found');
    await tx
      .update(runs)
      .set({
        status: 'waiting',
        cursor: 'ok',
        startedAt: when,
        waitFor: { kind: 'approval', nodeId: 'ok', stepId, since: when },
      })
      .where(eq(runs.id, runId));
    await tx.insert(steps).values([
      {
        id: newId('stp'),
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        runId,
        nodeId: 'n1',
        name: 'Trigger',
        type: 'trigger',
        status: 'completed',
        startedAt: when,
        input: { event: { data: GUEST } },
        output: { note: `Request from ${GUEST.guestName}`, ok: true },
        logs: [{ ts: when, level: 'info', msg: `Matched ${GUEST.reservationId}` }],
      },
      {
        id: stepId,
        orgId: s.tenant.orgId,
        workspaceId: s.ws,
        runId,
        nodeId: 'ok',
        name: 'Front desk approval',
        type: 'approval',
        status: 'waiting',
        startedAt: when,
      },
    ]);
    await tx.insert(approvals).values({
      id: approvalId,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      runId,
      stepId,
      flowId: run.flowId,
      nodeId: 'ok',
      stepName: 'Front desk approval',
      title: 'Early check-in',
      role: 'approver',
      sla: 'PT4H',
      slaDueAt: new Date(now.getTime() + 4 * 3_600_000).toISOString(),
      risk: 'medium',
      recommendation: { action: 'approve', reason: `${GUEST.guestName} is a returning guest` },
      context: { guestName: GUEST.guestName, reservationId: GUEST.reservationId },
      correlationId: run.correlationId,
      createdAt: when,
    });
    await tx.insert(agents).values({
      id: agentId,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      name: `Guest Experience ${agentId.slice(-6)}`,
      purpose: 'Front line for guest conversations.',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      systemPrompt: 'You are Guest Experience.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 4000,
    });
    await tx.insert(agentTurns).values({
      id: turnId,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      agentId,
      eventId,
      correlationId: run.correlationId,
      conversationId,
      status: 'completed',
      action: 'answered',
      intent: 'reply',
      message: GUEST.message,
      reply: `Hello ${GUEST.guestName}, let me check.`,
    });
    await tx.insert(conversationMessages).values({
      id: newId('msg'),
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      conversationId,
      channel: 'webchat',
      direction: 'outbound',
      body: `Hello ${GUEST.guestName}, your room is ready.`,
      turnId,
      idempotencyKey: `turn:${turnId}`,
      sentAt: when,
    });
    await tx.insert(notifications).values({
      id: newId('ntf'),
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      userId: s.created.userId,
      kind: 'approval_needed',
      title: 'Approval needed',
      body: 'Early check-in',
      href: `approvals?approval=${approvalId}`,
      subjectId: approvalId,
      dedupeKey: `approval_needed:${approvalId}`,
    });
  });
  const run = { runId, stepId, approvalId };
  if (!options.active) await finishRun(s, run, now);
  return run;
}

/**
 * Decides the approval, completes the parked step (its output names the guest, written only now)
 * and ends the run at `endedAt`; wait_for stays, as the engine leaves it on a finished run.
 */
async function finishRun(s: Setup, run: GuestRun, endedAt: Date): Promise<void> {
  await decideApproval(
    { tenant: s.tenant, role: 'owner' },
    s.ws,
    run.approvalId,
    { decision: 'approved', comment: `Fine for ${GUEST.guestName}` },
    { queue: quietQueue, now: () => new Date() },
  );
  const at = endedAt.toISOString();
  await withTenant(s.tenant, async (tx) => {
    await tx
      .update(steps)
      .set({
        status: 'completed',
        endedAt: at,
        output: { decision: 'approved', note: `Approved for ${GUEST.guestName}` },
      })
      .where(eq(steps.id, run.stepId as never));
    await tx
      .update(runs)
      .set({
        status: 'completed',
        endedAt: at,
        waitFor: { kind: 'approval', reservationId: GUEST.reservationId },
      })
      .where(eq(runs.id, run.runId));
  });
}

/** Each table of the workspace as one lower-cased string. */
async function dump(s: Setup) {
  return withTenant(s.tenant, async (tx) => {
    const text = (rows: unknown[]) => JSON.stringify(rows).toLowerCase();
    const ws = <T extends { workspaceId: unknown }>(t: T) => eq(t.workspaceId as never, s.ws);
    return {
      events: text(await tx.select({ d: events.data }).from(events).where(ws(events))),
      steps: text(
        await tx
          .select({ i: steps.input, o: steps.output, l: steps.logs })
          .from(steps)
          .where(ws(steps)),
      ),
      approvals: text(
        await tx
          .select({ c: approvals.context, r: approvals.recommendation, m: approvals.comment })
          .from(approvals)
          .where(ws(approvals)),
      ),
      runs: text(await tx.select({ w: runs.waitFor }).from(runs).where(ws(runs))),
      turns: text(
        await tx
          .select({ m: agentTurns.message, r: agentTurns.reply })
          .from(agentTurns)
          .where(ws(agentTurns)),
      ),
      messages: text(
        await tx
          .select({ b: conversationMessages.body })
          .from(conversationMessages)
          .where(ws(conversationMessages)),
      ),
      notifications: (await tx.select().from(notifications).where(ws(notifications))).length,
      subjectKeys: (await tx.select().from(subjectKeys).where(ws(subjectKeys))).length,
    };
  });
}

const sweptEntries = (s: Setup) =>
  withTenant(s.tenant, (tx) =>
    tx
      .select({
        seq: ledgerEntries.seq,
        summary: ledgerEntries.summary,
        actor: ledgerEntries.actor,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(and(eq(ledgerEntries.workspaceId, s.ws), eq(ledgerEntries.type, 'retention.swept')))
      .orderBy(desc(ledgerEntries.seq)),
  );

const only = (s: Setup) => async () => [{ orgId: s.tenant.orgId, workspaceId: s.ws }];

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected a rejection.');
}

/** What an attempt that died left on a turn that never decided (ADR 0008). */
const LEFT_BEHIND = {
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  fallback: false,
  tokensIn: 1,
  tokensOut: 1,
  costMicroPence: 0,
  costUnknown: false,
  lastCallCost: 0,
  calls: [
    {
      state: 'done',
      record: {
        contract: 'pms.find_booking',
        version: 1,
        callEventId: null,
        kind: 'connector',
        outcome: 'ok',
      },
      text: 'Let me look, Amelia Hart.',
      source: 'Property system',
      reason: null,
      result: '{"guest":"Amelia Hart"}',
      resultChars: 23,
    },
  ],
};
const LEFT_SCRUBBED = {
  ...LEFT_BEHIND,
  calls: [{ ...LEFT_BEHIND.calls[0], text: '[redacted]', result: '[redacted]' }],
};

describe('retention.sweep (FR-96)', () => {
  it('empties tool results left on a turn that never decided, past transcript days (ADR 0008)', async () => {
    const s = await setup();
    await guestRun(s);
    await withTenant(s.tenant, (tx) =>
      tx
        .update(agentTurns)
        .set({ status: 'running', action: null, toolProgress: LEFT_BEHIND })
        .where(eq(agentTurns.workspaceId, s.ws)),
    );
    const progress = () =>
      withTenant(s.tenant, (tx) =>
        tx
          .select({ progress: agentTurns.toolProgress })
          .from(agentTurns)
          .where(eq(agentTurns.workspaceId, s.ws)),
      );
    const clock = createFakeClock(new Date());
    await sweepRetention({ clock, workspaces: only(s) });
    expect(await progress()).toEqual([{ progress: LEFT_BEHIND }]);
    clock.advance(91 * DAY_MS);
    await sweepRetention({ clock, workspaces: only(s) });
    expect(await progress()).toEqual([{ progress: LEFT_SCRUBBED }]);
  });

  it('scrubs transcripts, then payloads and ledger payloads, once each, with a summary entry', async () => {
    const s = await setup();
    await guestRun(s);
    const clock = createFakeClock(new Date());

    // Nothing is past retention yet: nothing changes and nothing is written.
    const first = await sweepRetention({ clock, workspaces: only(s) });
    expect(first.failed).toEqual([]);
    expect(first.workspaces[0]?.entrySeq).toBeNull();
    expect((await dump(s)).turns).toContain('noon');

    // 91 days on: transcripts (90 days) and notifications (90 days) go, payloads (400) stay.
    clock.advance(91 * DAY_MS);
    const transcripts = await sweepRetention({ clock, workspaces: only(s) });
    expect(transcripts.workspaces[0]?.counts).toMatchObject({
      agentTurns: 1,
      messages: 1,
      events: 1,
      steps: 0,
      approvals: 0,
      notifications: 1,
      ledgerPayloads: 0,
    });
    let rows = await dump(s);
    expect(rows.turns).not.toContain('noon');
    expect(rows.turns).not.toContain('amelia');
    expect(rows.messages).not.toContain('amelia');
    expect(rows.events).not.toContain('noon');
    expect(rows.events).toContain('amelia hart');
    expect(rows.steps).toContain('amelia');
    expect(rows.notifications).toBe(0);

    // 401 days on: payloads, approvals and ledger payloads are scrubbed.
    clock.advance(310 * DAY_MS);
    const payloads = await sweepRetention({ clock, workspaces: only(s) });
    const counts = payloads.workspaces[0]?.counts;
    expect(counts).toMatchObject({ events: 1, runs: 1, steps: 2, approvals: 1 });
    expect(counts?.ledgerPayloads).toBeGreaterThan(0);
    rows = await dump(s);
    for (const table of ['events', 'runs', 'steps', 'approvals'] as const) {
      expect(rows[table]).not.toContain('amelia');
      expect(rows[table]).not.toContain('aa-24811');
      expect(rows[table]).toContain('[redacted]');
    }
    // The shape stays: keys and booleans survive the scrub.
    expect(rows.steps).toContain('"ok":true');
    expect(rows.subjectKeys).toBe(0);

    const ledger = await withTenant(s.tenant, (tx) =>
      tx
        .select({ payload: ledgerEntries.payload, redacted: ledgerEntries.redacted })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.workspaceId, s.ws)),
    );
    const redacted = ledger.filter((e) => e.redacted);
    expect(redacted.length).toBe(counts?.ledgerPayloads);
    expect(redacted[0]?.payload).toMatchObject({ redacted: true, reason: 'retention' });
    expect(JSON.stringify(redacted.map((e) => e.payload)).toLowerCase()).not.toContain('amelia');

    // One summary entry per sweep that changed rows; counts only, no personal data (D-95).
    const entries = await sweptEntries(s);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.summary).toMatch(
      /^Retention sweep: 5 payload rows, 0 transcript rows, \d+ ledger payloads redacted$/,
    );
    expect(entries[0]?.actor).toEqual({
      kind: 'system',
      id: 'retention.sweep',
      label: 'Retention sweep',
    });
    expect(JSON.stringify(entries).toLowerCase()).not.toMatch(/amelia|hart|aa-24811|noon/);

    // The watermarks make the next sweep at the same time touch no row twice. (The only ledger
    // payload it redacts is the summary just written: real time is behind the fake cutoff.)
    const again = await sweepRetention({ clock, workspaces: only(s) });
    expect(again.workspaces[0]?.counts).toEqual({
      events: 0,
      runs: 0,
      steps: 0,
      approvals: 0,
      agentTurns: 0,
      messages: 0,
      agentTestRuns: 0,
      shadowRuns: 0,
      handoffs: 0,
      errors: 0,
      notifications: 0,
      ledgerPayloads: 1,
    });

    const verified = await verifyLedgerIntegrity({ tenant: s.tenant, role: 'owner' }, s.ws);
    expect(verified.ok).toBe(true);
  });

  it('clears the text of hand-offs past transcript days by their own age, open or given back', async () => {
    const s = await setup();
    const other = await setup();
    const start = new Date();
    const text = { reason: 'Amelia Hart wants a person.', summary: 'Asks for noon.' };
    const add = async (to: Setup, daysOld: number, patch: { returnedAt?: string } = {}) => {
      const id = newId('hof');
      await withTenant(to.tenant, (tx) =>
        tx.insert(conversationHandoffs).values({
          id,
          orgId: to.tenant.orgId,
          workspaceId: to.ws,
          status: patch.returnedAt ? 'returned' : 'open',
          trigger: 'contract',
          actor: { kind: 'agent', id: newId('ag'), label: 'Guest Experience' },
          ...text,
          ...patch,
          conversationId: `conv-${id}`,
          channel: 'webchat',
          sourceKey: `evt:${id}`,
          createdAt: new Date(start.getTime() - daysOld * DAY_MS).toISOString(),
        }),
      );
      return id;
    };
    const read = (of: Setup) =>
      withTenant(of.tenant, async (tx) => {
        const rows = await tx
          .select()
          .from(conversationHandoffs)
          .where(eq(conversationHandoffs.workspaceId, of.ws));
        return Object.fromEntries(
          rows.map((r) => [r.id, { reason: r.reason, summary: r.summary, status: r.status }]),
        );
      });
    const open = await add(s, 91);
    const returned = await add(s, 120, { returnedAt: start.toISOString() });
    const recent = await add(s, 89);
    const elsewhere = await add(other, 91);
    // A release before this one had already swept transcripts past these hand-offs.
    await withTenant(s.tenant, (tx) =>
      tx.insert(retentionState).values({
        workspaceId: s.ws,
        orgId: s.tenant.orgId,
        transcriptThrough: new Date(start.getTime() - 90 * DAY_MS).toISOString(),
      }),
    );

    const clock = createFakeClock(start);
    const swept = await sweepRetention({ clock, workspaces: only(s) });
    expect(swept.failed).toEqual([]);
    expect(swept.workspaces[0]?.counts.handoffs).toBe(2);
    const cleared = { reason: '[redacted]', summary: '[redacted]' };
    expect(await read(s)).toEqual({
      [open]: { ...cleared, status: 'open' },
      [returned]: { ...cleared, status: 'returned' },
      [recent]: { ...text, status: 'open' },
    });
    expect(await read(other)).toEqual({ [elsewhere]: { ...text, status: 'open' } });
    const [entry] = await sweptEntries(s);
    expect(entry?.payload).toMatchObject({ counts: { handoffs: 2 } });
    expect(entry?.summary).toContain('2 transcript rows');

    const again = await sweepRetention({ clock, workspaces: only(s) });
    expect(again.workspaces[0]?.counts.handoffs).toBe(0);
  });

  it('clears the error text of ended runs and their steps past payload days, older runs included', async () => {
    const s = await setup();
    const other = await setup();
    const fail = async (of: Setup, run: GuestRun) =>
      withTenant(of.tenant, async (tx) => {
        await tx.update(runs).set({ error: 'No room for Amelia' }).where(eq(runs.id, run.runId));
        await tx
          .update(steps)
          .set({ error: 'No room for Amelia' })
          .where(eq(steps.id, run.stepId as never));
      });
    const errors = (of: Setup, run: GuestRun) =>
      withTenant(of.tenant, async (tx) => {
        const [r] = await tx.select({ e: runs.error }).from(runs).where(eq(runs.id, run.runId));
        const all = await tx
          .select({ e: steps.error })
          .from(steps)
          .where(eq(steps.runId, run.runId));
        return [r?.e, ...all.map((x) => x.e).filter((e) => e !== null)];
      });
    const kept = ['No room for Amelia', 'No room for Amelia'];
    const ended = await guestRun(s);
    const active = await guestRun(s, { active: true });
    const elsewhere = await guestRun(other);
    await fail(s, ended);
    await fail(s, active);
    await fail(other, elsewhere);

    // Past transcript days the operator still needs the error.
    const clock = createFakeClock(new Date());
    clock.advance(91 * DAY_MS);
    await sweepRetention({ clock, workspaces: only(s) });
    expect(await errors(s, ended)).toEqual(kept);

    // A release before this one had already swept payloads past these runs.
    clock.advance(310 * DAY_MS);
    await withTenant(s.tenant, (tx) =>
      tx
        .update(retentionState)
        .set({
          payloadThrough: new Date(clock.now().getTime() - 400 * DAY_MS).toISOString(),
          errorThrough: null,
        })
        .where(eq(retentionState.workspaceId, s.ws)),
    );
    const swept = await sweepRetention({ clock, workspaces: only(s) });
    expect(swept.failed).toEqual([]);
    expect(swept.workspaces[0]?.counts).toMatchObject({ steps: 0, errors: 2 });
    expect(await errors(s, ended)).toEqual(['[redacted]', '[redacted]']);
    expect(await errors(s, active)).toEqual(kept);
    expect(await errors(other, elsewhere)).toEqual(kept);
    const [entry] = await sweptEntries(s);
    expect(entry?.summary).toContain(', 2 error texts, ');
    expect(entry?.payload).toMatchObject({ counts: { errors: 2 } });

    const again = await sweepRetention({ clock, workspaces: only(s) });
    expect(again.workspaces[0]?.counts.errors).toBe(0);
  });

  it('respects legal hold and catches up once it is lifted', async () => {
    const s = await setup();
    await guestRun(s);
    const owner = { tenant: s.tenant, role: 'owner', workspace: { id: s.ws } };
    const before = await getRetention(owner);
    await updateRetention(owner, {
      expectedUpdatedAt: before.updatedAt,
      retention: before.retention,
      legalHold: true,
    });

    const clock = createFakeClock(new Date(Date.now() + 500 * DAY_MS));
    // Every workspace (retention_workspaces()), this one included.
    const held = await sweepRetention({ clock });
    const mine = held.workspaces.find((w) => w.workspaceId === s.ws);
    expect(mine?.skipped).toBe('legal_hold');
    let rows = await dump(s);
    expect(rows.events).toContain('amelia');
    expect(rows.turns).toContain('noon');
    expect(rows.notifications).toBe(1);
    expect(await sweptEntries(s)).toHaveLength(0);

    const current = await getRetention(owner);
    await updateRetention(owner, {
      expectedUpdatedAt: current.updatedAt,
      retention: current.retention,
      legalHold: false,
      confirm: 'REDACT',
    });
    const lifted = await sweepRetention({ clock, workspaces: only(s) });
    expect(lifted.workspaces[0]?.skipped).toBeNull();
    rows = await dump(s);
    expect(rows.events).not.toContain('amelia');
    expect(rows.turns).not.toContain('noon');
    expect(await sweptEntries(s)).toHaveLength(1);
  });
});

describe('retention.sweep and rows still changing (Phase 5+6 review, D-156)', () => {
  it('keeps an active run and its pending approval and conversation, then scrubs them once it ends', async () => {
    const s = await setup();
    const run = await guestRun(s, { active: true });
    const clock = createFakeClock(new Date(Date.now() + 401 * DAY_MS));

    // Past both periods, but the run waits on a pending approval: nothing of it is touched.
    const held = await sweepRetention({ clock, workspaces: only(s) });
    expect(held.workspaces[0]?.counts).toMatchObject({
      events: 0,
      runs: 0,
      steps: 0,
      approvals: 0,
      agentTurns: 0,
      messages: 0,
    });
    let rows = await dump(s);
    expect(rows.events).toContain('amelia');
    expect(rows.events).toContain('noon');
    expect(rows.steps).toContain('amelia');
    expect(rows.approvals).toContain('amelia');
    expect(rows.turns).toContain('noon');
    expect(rows.messages).toContain('amelia');

    // The approver decides (the comment is written now), the parked step's output is written
    // and the run ends, all after their creation day was swept.
    await finishRun(s, run, clock.now());
    clock.advance(401 * DAY_MS);
    const later = await sweepRetention({ clock, workspaces: only(s) });
    expect(later.workspaces[0]?.counts).toMatchObject({
      events: 1,
      runs: 1,
      steps: 2,
      approvals: 1,
      agentTurns: 1,
      messages: 1,
    });
    rows = await dump(s);
    for (const table of ['events', 'runs', 'steps', 'approvals', 'turns', 'messages'] as const) {
      expect(rows[table]).not.toContain('amelia');
      expect(rows[table]).not.toContain('aa-24811');
    }
    expect(rows.approvals).toContain('"m":"[redacted]"');
  });

  it('lets only the owner functions redact a decided approval comment', async () => {
    const s = await setup();
    const run = await guestRun(s);
    const error = await rejection(
      withTenant(s.tenant, async (tx) => {
        await tx.execute(sql`SELECT set_config('conduit.privacy_scrub', 'on', true)`);
        await tx
          .update(approvals)
          .set({ comment: '[redacted]' })
          .where(eq(approvals.id, run.approvalId as never));
      }),
    );
    expect(String((error as { cause?: unknown }).cause ?? error)).toMatch(/already decided/);
  });
});

describe('Retention tab (FR-96)', () => {
  it('saves the settings with retention.updated and refuses stale forms and other roles', async () => {
    const s = await setup();
    const owner = { tenant: s.tenant, role: 'owner', workspace: { id: s.ws } };
    const read = await getRetention(owner);
    expect(read.retention).toEqual({ ledgerYears: 6, payloadDays: 400, transcriptDays: 90 });
    expect(read.legalHold).toBe(false);

    const unchanged = await updateRetention(owner, {
      expectedUpdatedAt: read.updatedAt,
      retention: read.retention,
      legalHold: false,
    });
    expect(unchanged.changed).toBe(false);

    // Redacting sooner needs the typed confirmation (D-156).
    expect(
      await rejection(
        updateRetention(owner, {
          expectedUpdatedAt: read.updatedAt,
          retention: { ledgerYears: 7, payloadDays: 30, transcriptDays: 14 },
          legalHold: false,
        }),
      ),
    ).toBeInstanceOf(ValidationFailed);
    const saved = await updateRetention(owner, {
      expectedUpdatedAt: read.updatedAt,
      retention: { ledgerYears: 7, payloadDays: 30, transcriptDays: 14 },
      legalHold: false,
      confirm: 'REDACT',
    });
    expect(saved.changed).toBe(true);
    expect(saved.settings.retention.payloadDays).toBe(30);

    const [entry] = await withTenant(s.tenant, (tx) =>
      tx
        .select({
          summary: ledgerEntries.summary,
          subject: ledgerEntries.subject,
          payload: ledgerEntries.payload,
        })
        .from(ledgerEntries)
        .where(
          and(eq(ledgerEntries.workspaceId, s.ws), eq(ledgerEntries.type, 'retention.updated')),
        ),
    );
    expect(entry).toEqual({
      summary: 'Retention updated',
      subject: { kind: 'policy', id: s.ws },
      payload: {
        before: { ledger: 6, payloads: 400, transcripts: 90, hold: false },
        after: { ledger: 7, payloads: 30, transcripts: 14, hold: false },
      },
    });

    expect(
      await rejection(
        updateRetention(owner, {
          expectedUpdatedAt: read.updatedAt,
          retention: read.retention,
          legalHold: true,
        }),
      ),
    ).toBeInstanceOf(Conflict);
    expect(
      await rejection(
        updateRetention(owner, {
          expectedUpdatedAt: saved.settings.updatedAt,
          retention: { ledgerYears: 6, payloadDays: 3, transcriptDays: 90 },
          legalHold: false,
        }),
      ),
    ).toBeInstanceOf(ValidationFailed);
    expect(await rejection(getRetention({ ...owner, role: 'builder' }))).toBeInstanceOf(Forbidden);
  });
});
