// Data subject requests end to end against the real migrations and roles (BUILD_PLAN T6.2, SPEC
// FR-95, D-33, D-148). A guest's event goes through gateway.publish(), its run parks at an approval
// that is then decided with a comment, and the run has steps, an agent turn, a web chat message
// and a notification carrying the guest's details. Accept: after redaction the guest's details are
// gone from every table, the ledger still verifies, and `dsar.redaction` holds only a digest.

import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  type EventId,
  type HandoffId,
  type JobQueue,
  newId,
  type RunId,
  runMigrations,
  type ShadowRunId,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFlowRouter, publish } from '@weir/gateway';
import {
  blankFlowDraft,
  type FlowDraft,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decideApproval } from '../approvals/decide';
import { createFlow, publishFlow } from '../flows/manage';
import { getPolicySettings, updatePolicies } from '../guardrails/guardrails';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { verifyLedgerIntegrity } from '../ledger/verify';
import { dsarSubjectDigest, exportDataSubject, redactDataSubject, searchDataSubject } from './dsar';
import { reindexSubjectKeys } from './subject-keys';

const {
  agents,
  agentTurns,
  approvals,
  conversationHandoffs,
  conversationMessages,
  events,
  ledgerEntries,
  notifications,
  runs,
  shadowRuns,
  steps,
  workspaces,
} = schema;

const EVENT = 'guest.checkin.requested';
const GUEST = {
  guestName: 'Amelia Hart',
  email: 'amelia.hart@example.com',
  phone: '+447700900123',
  reservationId: 'AA-24811',
  message: 'Could I check in at noon? Amelia',
};
const OTHER = {
  guestName: 'Jane Smith',
  reservationId: 'AA-26001',
  message: 'Late checkout please',
};
/** Every form the guest's details could take in a stored row. */
const TRACES = ['amelia', 'hart', 'aa-24811', '7700900123', 'noon'];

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
      email: `owner${counter}@dsar.example`,
      password: 'correct horse battery staple',
      organisationName: `Privacy ${counter}`,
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

interface GuestRunOptions {
  conversationId?: string;
  /** The approval's details and fields, and the values approved (D-314). */
  form?: { details: string; fields: Record<string, unknown>[]; values: Record<string, string> };
}

/** Publishes a guest event and leaves its run with every kind of row DSAR must reach. */
async function guestRun(
  s: Setup,
  data: Record<string, string>,
  options: GuestRunOptions = {},
): Promise<{ runId: RunId; agentId: AgentId }> {
  const now = new Date();
  const conversationId = options.conversationId ?? `conv_${newId('msg').slice(-12)}`;
  const result = await publish(
    s.tenant,
    {
      workspaceId: s.ws,
      name: EVENT,
      data: { ...data, conversationId },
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
        input: { event: { data } },
        output: { note: `Request from ${data.guestName}`, nested: [{ email: data.email ?? '' }] },
        logs: [{ ts: when, level: 'info', msg: `Matched ${data.reservationId}` }],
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
      title: `Early check-in for ${data.guestName}`,
      role: 'approver',
      sla: 'PT4H',
      slaDueAt: new Date(now.getTime() + 4 * 3_600_000).toISOString(),
      risk: 'medium',
      recommendation: { action: 'approve', reason: `${data.guestName} is a returning guest` },
      context: { guestName: data.guestName, reservationId: data.reservationId },
      ...(options.form ? { details: options.form.details, fields: options.form.fields } : {}),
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
      message: data.message,
      reply: `Hello ${data.guestName}, let me check.`,
    });
    await tx.insert(conversationMessages).values({
      id: newId('msg'),
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      conversationId,
      channel: 'webchat',
      direction: 'outbound',
      body: `Hello ${data.guestName}, your room is ready.`,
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
      body: `Early check-in for ${data.guestName} · Early check-in`,
      href: `approvals?approval=${approvalId}`,
      subjectId: approvalId,
      dedupeKey: `approval_needed:${approvalId}`,
    });
  });
  await decideApproval(
    { tenant: s.tenant, role: 'owner' },
    s.ws,
    approvalId,
    {
      decision: 'approved',
      comment: `Fine for ${data.guestName}`,
      ...(options.form ? { values: options.form.values } : {}),
    },
    { queue: quietQueue, now: () => new Date() },
  );
  return { runId, agentId };
}

/** A hand-off as raiseHandoff() stores it, and the bell notification about it. */
async function addHandoff(
  s: Setup,
  of: { conversationId?: string; runId?: RunId },
  text: { reason: string; summary: string },
): Promise<HandoffId> {
  const id = newId('hof');
  await withTenant(s.tenant, async (tx) => {
    await tx.insert(conversationHandoffs).values({
      id,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      trigger: 'contract',
      actor: { kind: 'agent', id: newId('ag'), label: 'Guest Experience' },
      ...text,
      conversationId: of.conversationId ?? null,
      channel: of.conversationId ? 'hubspot' : null,
      runId: of.runId ?? null,
      sourceKey: `evt:${id}`,
    });
    await tx.insert(notifications).values({
      id: newId('ntf'),
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      userId: s.created.userId,
      kind: 'handoff_requested',
      title: 'Hand-off',
      body: text.reason,
      href: `handoffs?handoff=${id}`,
      subjectId: id,
      dedupeKey: `handoff_requested:${id}`,
    });
  });
  return id;
}

/** A replay of HubSpot thread `threadId` of account `portalId` (D-320). */
async function addShadowRun(
  s: Setup,
  agentId: AgentId,
  portalId: string,
  threadId: string,
  guestName: string,
): Promise<ShadowRunId> {
  const id = newId('shr');
  await withTenant(s.tenant, (tx) =>
    tx.insert(shadowRuns).values({
      id,
      orgId: s.tenant.orgId,
      workspaceId: s.ws,
      agentId,
      portalId,
      threadId,
      title: `Early check-in for ${guestName}`,
      guestName,
      thread: [{ from: 'guest', text: `This is ${guestName}`, at: '2026-12-01T10:00:00.000Z' }],
      total: 1,
    }),
  );
  return id;
}

/** The workspace's hand-offs by ID, and the bodies of the notifications about them. */
async function handoffsOf(s: Setup) {
  return withTenant(s.tenant, async (tx) => {
    const rows = await tx
      .select()
      .from(conversationHandoffs)
      .where(eq(conversationHandoffs.workspaceId, s.ws));
    const notices = await tx
      .select({ id: notifications.subjectId, body: notifications.body })
      .from(notifications)
      .where(and(eq(notifications.workspaceId, s.ws), eq(notifications.kind, 'handoff_requested')));
    return {
      text: Object.fromEntries(rows.map((r) => [r.id, { reason: r.reason, summary: r.summary }])),
      status: rows.map((r) => r.status),
      notices: Object.fromEntries(notices.map((n) => [n.id, n.body])),
    };
  });
}

const shadowRunIds = (s: Setup) =>
  withTenant(s.tenant, async (tx) =>
    (
      await tx
        .select({ id: shadowRuns.id })
        .from(shadowRuns)
        .where(eq(shadowRuns.workspaceId, s.ws))
    )
      .map((r) => r.id)
      .sort(),
  );

/** Every stored row of the workspace that DSAR covers, as one lower-cased string per table. */
async function dump(s: Setup): Promise<Record<string, string>> {
  return withTenant(s.tenant, async (tx) => {
    const text = (rows: unknown[]) => JSON.stringify(rows).toLowerCase();
    const where = <T extends { workspaceId: unknown }>(t: T) => eq(t.workspaceId as never, s.ws);
    return {
      events: text(await tx.select().from(events).where(where(events))),
      runs: text(await tx.select().from(runs).where(where(runs))),
      steps: text(await tx.select().from(steps).where(where(steps))),
      agentTurns: text(await tx.select().from(agentTurns).where(where(agentTurns))),
      messages: text(
        await tx.select().from(conversationMessages).where(where(conversationMessages)),
      ),
      approvals: text(await tx.select().from(approvals).where(where(approvals))),
      notifications: text(await tx.select().from(notifications).where(where(notifications))),
      ledger: text(
        await tx
          .select({ summary: ledgerEntries.summary, payload: ledgerEntries.payload })
          .from(ledgerEntries)
          .where(where(ledgerEntries)),
      ),
    };
  });
}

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

describe('DSAR (FR-95)', () => {
  it('exports and empties the tool results of a turn that has not decided, and keeps that it called (ADR 0008)', async () => {
    const s = await setup();
    await guestRun(s, GUEST);
    await withTenant(s.tenant, (tx) =>
      tx
        .update(agentTurns)
        .set({ status: 'running', action: null, toolProgress: LEFT_BEHIND })
        .where(eq(agentTurns.workspaceId, s.ws)),
    );
    const actor = { tenant: s.tenant, role: 'owner' };
    const exported = await exportDataSubject(actor, s.ws, 'Amelia Hart');
    expect(exported.agentTurns).toMatchObject([{ toolProgress: LEFT_BEHIND }]);
    await redactDataSubject(actor, s.ws, {
      q: 'Amelia Hart',
      reason: 'erasure_request',
      confirm: 'REDACT',
    });
    const rows = await withTenant(s.tenant, (tx) =>
      tx
        .select({ progress: agentTurns.toolProgress })
        .from(agentTurns)
        .where(eq(agentTurns.workspaceId, s.ws)),
    );
    expect(rows).toEqual([{ progress: LEFT_SCRUBBED }]);
  });

  it('finds, exports and redacts one subject in every table, and the ledger still verifies', async () => {
    const s = await setup();
    const actor = { tenant: s.tenant, role: 'owner' };
    await guestRun(s, GUEST);
    await guestRun(s, OTHER);

    // Search: case-insensitive exact keys, by name, email, phone digits or reservation.
    const byName = await searchDataSubject(actor, s.ws, 'amelia hart');
    expect(byName.counts).toMatchObject({
      events: 1,
      runs: 1,
      steps: 2,
      agentTurns: 1,
      messages: 1,
      approvals: 1,
    });
    expect(byName.counts.ledger).toBeGreaterThanOrEqual(2);
    expect(byName.recent).toEqual([expect.objectContaining({ name: EVENT })]);
    for (const q of ['AMELIA.HART@example.com', '447700900123', 'aa-24811']) {
      expect((await searchDataSubject(actor, s.ws, q)).counts.events).toBe(1);
    }
    expect((await searchDataSubject(actor, s.ws, 'Amelia')).counts.events).toBe(0);

    // Export: grouped by table, recorded with a digest only.
    const exported = await exportDataSubject(actor, s.ws, 'Amelia Hart');
    expect(exported.events).toHaveLength(1);
    expect(JSON.stringify(exported)).toContain('amelia.hart@example.com');
    expect(exported.approvals).toEqual([
      expect.objectContaining({ comment: 'Fine for Amelia Hart' }),
    ]);
    expect(exported.messages).toHaveLength(1);
    expect(exported.ledger.length).toBe(byName.counts.ledger);

    // Redaction needs the exact confirmation word and a role with dsar:redact.
    const bad = await rejection(
      redactDataSubject(actor, s.ws, {
        q: 'Amelia Hart',
        reason: 'erasure_request',
        confirm: 'redact',
      }),
    );
    expect(bad).toBeInstanceOf(ValidationFailed);
    expect(
      await rejection(
        redactDataSubject({ tenant: s.tenant, role: 'builder' }, s.ws, {
          q: 'Amelia Hart',
          reason: 'erasure_request',
          confirm: 'REDACT',
        }),
      ),
    ).toBeInstanceOf(Forbidden);

    const done = await redactDataSubject(actor, s.ws, {
      q: 'AA-24811',
      reason: 'erasure_request',
      confirm: 'REDACT',
    });
    expect(done.counts).toMatchObject({
      events: 1,
      runs: 1,
      steps: 2,
      agentTurns: 1,
      messages: 1,
      approvals: 1,
      notifications: 1,
      ledger: byName.counts.ledger,
    });

    // Accept: the redacted fields are gone from every table; the other guest is untouched.
    const after = await dump(s);
    for (const [table, content] of Object.entries(after)) {
      for (const trace of TRACES) {
        expect(content.includes(trace), `${table} still holds "${trace}"`).toBe(false);
      }
      if (table !== 'ledger' && table !== 'runs') {
        expect(content, `${table} lost the other guest`).toContain(
          table === 'notifications' || table === 'approvals' || table === 'messages'
            ? 'jane smith'
            : table === 'agentTurns'
              ? 'late checkout please'
              : 'aa-26001',
        );
      }
    }
    expect(after.ledger).toContain('jane smith');
    expect(after.events).toContain('[redacted]');

    // Accept: the chain still verifies through the retained payload digests.
    const verified = await verifyLedgerIntegrity({ tenant: s.tenant, role: 'owner' }, s.ws);
    expect(verified).toMatchObject({ ok: true, failures: 0 });

    // dsar.redaction and dsar.export carry the subject digest, never the key or a name.
    const audit = await withTenant(s.tenant, (tx) =>
      tx
        .select()
        .from(ledgerEntries)
        .where(sql`${ledgerEntries.workspaceId} = ${s.ws} AND ${ledgerEntries.type} LIKE 'dsar.%'`)
        .orderBy(ledgerEntries.seq),
    );
    expect(audit.map((e) => e.type)).toEqual(['dsar.export', 'dsar.redaction']);
    const redaction = audit[1];
    expect(redaction?.subject).toEqual({
      kind: 'dsar',
      id: dsarSubjectDigest(s.tenant.orgId, 'aa-24811'),
    });
    expect(redaction?.payload).toMatchObject({ reason: 'erasure_request', counts: done.counts });
    expect(redaction?.summary).toBe(
      `Personal data redacted for one subject (Erasure request (GDPR Art. 17)): ${done.counts.ledger} ledger payloads, 1 event`,
    );
    expect(JSON.stringify(audit).toLowerCase()).not.toMatch(/amelia|aa-24811/);
    expect(audit.map((e) => e.summary).join(' ')).not.toMatch(/Morgan/);

    // Nothing is left to find, and a second redaction has nothing to do.
    expect((await searchDataSubject(actor, s.ws, 'Amelia Hart')).counts.events).toBe(0);
    expect(
      await rejection(
        redactDataSubject(actor, s.ws, {
          q: 'Amelia Hart',
          reason: 'erasure_request',
          confirm: 'REDACT',
        }),
      ),
    ).toBeInstanceOf(NotFound);
  });

  it('finds, exports and redacts the hand-offs of the subject, and no others', async () => {
    const s = await setup();
    const other = await setup();
    const actor = { tenant: s.tenant, role: 'owner' };
    const conversationId = 'hubspot-111-222';
    const text = {
      reason: 'Amelia Hart wants a person.',
      summary: 'The guest asks for noon and is upset about the lift.',
    };
    const { runId } = await guestRun(s, GUEST, { conversationId });
    await guestRun(s, OTHER, { conversationId: 'hubspot-111-333' });
    await guestRun(other, GUEST, { conversationId });
    const ofConversation = await addHandoff(s, { conversationId }, text);
    const ofRun = await addHandoff(s, { runId }, { reason: 'The run failed.', summary: '' });
    const ofOther = await addHandoff(s, { conversationId: 'hubspot-111-333' }, text);
    const elsewhere = await addHandoff(other, { conversationId }, text);
    // A second workspace of the same organisation, which the person redacting can also open.
    const second = newId('ws');
    await withTenant({ ...s.tenant, workspaceIds: [second] }, (tx) =>
      tx.insert(workspaces).values({ id: second, orgId: s.tenant.orgId, name: 'Second' }),
    );
    const sibling: Setup = { ...s, ws: second, tenant: { ...s.tenant, workspaceIds: [second] } };
    const ofSibling = await addHandoff(sibling, { conversationId }, text);
    actor.tenant = { ...s.tenant, workspaceIds: [s.ws, second] };

    expect((await searchDataSubject(actor, s.ws, 'Amelia Hart')).counts.handoffs).toBe(2);
    const exported = await exportDataSubject(actor, s.ws, 'Amelia Hart');
    expect(exported.counts.handoffs).toBe(2);
    expect(exported.handoffs).toHaveLength(2);
    expect(exported.handoffs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ofConversation, conversationId, ...text }),
        expect.objectContaining({ id: ofRun, runId, reason: 'The run failed.' }),
      ]),
    );

    const done = await redactDataSubject(actor, s.ws, {
      q: 'Amelia Hart',
      reason: 'erasure_request',
      confirm: 'REDACT',
    });
    // The approval's notification and the two about the hand-offs.
    expect(done.counts).toMatchObject({ handoffs: 2, notifications: 3 });
    const [entry] = await withTenant(s.tenant, (tx) =>
      tx
        .select({ payload: ledgerEntries.payload })
        .from(ledgerEntries)
        .where(and(eq(ledgerEntries.workspaceId, s.ws), eq(ledgerEntries.seq, done.seq))),
    );
    expect(entry?.payload).toMatchObject({ counts: { handoffs: 2, shadowRuns: 0 } });

    const after = await handoffsOf(s);
    expect(after.text).toEqual({
      [ofConversation]: { reason: '[redacted]', summary: '[redacted]' },
      [ofRun]: { reason: '[redacted]', summary: '' },
      [ofOther]: text,
    });
    expect(after.status).toEqual(['open', 'open', 'open']);
    expect(after.notices).toEqual({
      [ofConversation]: '[redacted]',
      [ofRun]: '[redacted]',
      [ofOther]: text.reason,
    });
    // The same conversation ID in another workspace.
    expect((await handoffsOf(sibling)).text).toEqual({ [ofSibling]: text });
    expect((await handoffsOf(other)).text).toEqual({ [elsewhere]: text });
  });

  it('exports the shadow runs of the subject and deletes them on redaction, and no others', async () => {
    const s = await setup();
    const other = await setup();
    const actor = { tenant: s.tenant, role: 'owner' };
    const conversationId = 'hubspot-111-222';
    const mine = await guestRun(s, GUEST, { conversationId });
    const theirs = await guestRun(other, GUEST, { conversationId });
    const replay = await addShadowRun(s, mine.agentId, '111', '222', 'Amelia Hart');
    const again = await addShadowRun(s, mine.agentId, '111', '222', 'Amelia Hart');
    const kept = [
      await addShadowRun(s, mine.agentId, '111', '333', 'Jane Smith'),
      // The same thread number in another HubSpot account is another conversation.
      await addShadowRun(s, mine.agentId, '999', '222', 'Jane Smith'),
    ].sort();
    const elsewhere = await addShadowRun(other, theirs.agentId, '111', '222', 'Amelia Hart');

    expect((await searchDataSubject(actor, s.ws, 'Amelia Hart')).counts.shadowRuns).toBe(2);
    const exported = await exportDataSubject(actor, s.ws, 'Amelia Hart');
    expect(exported.shadowRuns).toHaveLength(2);
    expect(exported.shadowRuns).toEqual(
      expect.arrayContaining(
        [replay, again].map((id) =>
          expect.objectContaining({
            id,
            guestName: 'Amelia Hart',
            thread: [expect.objectContaining({ text: 'This is Amelia Hart' })],
          }),
        ),
      ),
    );

    const done = await redactDataSubject(actor, s.ws, {
      q: 'Amelia Hart',
      reason: 'erasure_request',
      confirm: 'REDACT',
    });
    expect(done.counts.shadowRuns).toBe(2);
    expect(await shadowRunIds(s)).toEqual(kept);
    expect(await shadowRunIds(other)).toEqual([elsewhere]);
  });

  it('exports the details, the fields and the decided values of approvals (D-314)', async () => {
    const s = await setup();
    const fields = [
      { key: 'note', label: 'Note', type: 'text', value: 'Dear Amelia', required: true },
    ];
    await guestRun(s, GUEST, {
      form: { details: 'Booking of Amelia Hart', fields, values: { note: 'Dear Ms Hart' } },
    });
    const exported = await exportDataSubject(
      { tenant: s.tenant, role: 'owner' },
      s.ws,
      'Amelia Hart',
    );
    expect(exported.approvals).toEqual([
      expect.objectContaining({
        details: 'Booking of Amelia Hart',
        fields,
        decidedValues: { note: 'Dear Ms Hart' },
      }),
    ]);
  });

  it('finds the subject through the subject key index, not a scan (as weir_app, under RLS)', async () => {
    const s = await setup();
    // 50,000 other index rows in the workspace (a bulk fixture, not application code).
    await withTenant(s.tenant, (tx) =>
      tx.execute(sql`
        INSERT INTO subject_keys (org_id, workspace_id, key_digest, source_kind, source_id,
                                  correlation_id)
        SELECT ${s.tenant.orgId}, ${s.ws}, encode(sha256(convert_to(i::text, 'UTF8')), 'hex'),
               'event', 'evt_0' || lpad(i::text, 25, '0'), 'cor_0' || lpad(i::text, 25, '0')
          FROM generate_series(1, 50000) AS i`),
    );
    await pg.psql('ANALYZE subject_keys', 'weir_owner');
    const plan = await withTenant(s.tenant, async (tx) => {
      const result = await tx.execute<{ 'QUERY PLAN': string }>(sql`
        EXPLAIN SELECT source_id FROM subject_keys WHERE workspace_id = ${s.ws}
          AND key_digest = ANY (subject_key_digests(${s.tenant.orgId}, 'Amelia Hart'))`);
      return result.rows.map((r) => r['QUERY PLAN']).join('\n');
    });
    expect(plan).toContain('subject_keys_pkey');
    expect(plan).not.toContain('Seq Scan');
  });

  it('is confined to the tenant: other workspaces, viewers and dsar_scrub outside the context', async () => {
    const a = await setup();
    const b = await setup();
    await guestRun(b, GUEST);
    const outsider = { tenant: a.tenant, role: 'owner' };
    expect(await rejection(searchDataSubject(outsider, b.ws, 'Amelia Hart'))).toBeInstanceOf(
      NotFound,
    );
    expect((await searchDataSubject(outsider, a.ws, 'Amelia Hart')).counts.events).toBe(0);
    expect(
      await rejection(searchDataSubject({ tenant: b.tenant, role: 'viewer' }, b.ws, 'Amelia Hart')),
    ).toBeInstanceOf(Forbidden);
    const refused = await rejection(
      withTenant(a.tenant, (tx) =>
        tx.execute(sql`SELECT dsar_scrub(${b.ws}, '{}', '{}', '{}', '{}', '{}', '{}',
          '{guestName}', '{}')`),
      ),
    );
    expect(String((refused as Error).message)).toMatch(/dsar_scrub|tenant context/);
    expect(
      (await searchDataSubject({ tenant: b.tenant, role: 'admin' }, b.ws, 'Amelia Hart')).counts
        .events,
    ).toBe(1);
  });

  it('matches subject terms as whole words and replaces only the term (Phase 5+6 review, D-156)', async () => {
    const q = (query: string) => pg.psql(query, 'weir_owner');
    expect(await q(`SELECT privacy_mentions('Annual channel review', ARRAY['Ann'])`)).toBe('f');
    expect(await q(`SELECT privacy_mentions('Call ann tomorrow', ARRAY['Ann'])`)).toBe('t');
    expect(
      await q(`SELECT privacy_scrub_text('Ann booked the Annual suite for ANN.', ARRAY['Ann'])`),
    ).toBe('[redacted] booked the Annual suite for [redacted].');
    expect(
      await q(
        `SELECT privacy_scrub_jsonb('{"note":"Room for Amelia Hart, channel web","n":["Annual"]}'::jsonb, ARRAY['email'], ARRAY['Amelia Hart','Ann'])::text`,
      ),
    ).toBe('{"n": ["Annual"], "note": "Room for [redacted], channel web"}');
    expect(
      await q(`SELECT privacy_scrub_text('Mail a.b@example.com now', ARRAY['a.b@example.com'])`),
    ).toBe('Mail [redacted] now');
  });

  it('re-indexes older rows when a PII field is added on Guardrails (Phase 5+6 review, D-156)', async () => {
    const s = await setup();
    await guestRun(s, { ...GUEST, loyaltyId: 'LY-778812' });
    await guestRun(s, { ...OTHER, loyaltyId: 'LY-990011' });
    const actor = { tenant: s.tenant, role: 'owner' };
    expect((await searchDataSubject(actor, s.ws, 'LY-778812')).counts.events).toBe(0);

    const sent: { queue: string; data: unknown; key?: string }[] = [];
    const queue: JobQueue = {
      ...quietQueue,
      send: async (_tx, q, data, options) => {
        sent.push({
          queue: q,
          data,
          ...(options?.singletonKey ? { key: options.singletonKey } : {}),
        });
        return '1';
      },
    };
    const guard = { ...actor, workspace: { id: s.ws }, user: { id: s.created.userId, name: 'M' } };
    const current = await getPolicySettings(guard);
    await updatePolicies(
      guard,
      {
        expectedUpdatedAt: current.updatedAt,
        settings: { ...current.settings, piiFields: [...current.settings.piiFields, 'loyaltyId'] },
      },
      { queue },
    );
    expect(sent).toEqual([
      {
        queue: 'subject_keys.reindex',
        data: { orgId: s.tenant.orgId, workspaceId: s.ws },
        key: s.ws,
      },
    ]);

    // The job (batches of one, so the cursor is exercised) indexes the older rows.
    const result = await reindexSubjectKeys(
      { orgId: s.tenant.orgId, workspaceId: s.ws },
      { batchSize: 1 },
    );
    expect(result.events).toBeGreaterThanOrEqual(2);
    expect((await searchDataSubject(actor, s.ws, 'ly-778812')).counts.events).toBe(1);
    // Running it again adds nothing new and still finds the subject.
    await reindexSubjectKeys({ orgId: s.tenant.orgId, workspaceId: s.ws });
    expect((await searchDataSubject(actor, s.ws, 'LY-990011')).counts.events).toBe(1);
  });
});
