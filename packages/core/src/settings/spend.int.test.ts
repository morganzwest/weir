// Spend dashboard, daily roll-up, spend alerts and invoice download against the real migrations,
// roles and RLS (SPEC FR-47, FR-102, FR-120, D-283, D-284, D-285): turns and flow agent steps by
// day in the organisation's time zone, scrubbed steps left out, the roll-up keeping old days after
// their source rows change, rules managed by Owner and Admin only with ledger entries, a rule
// firing at most once per period, and invoices drawn as a PDF for Owner and Admin only.

import {
  type AgentId,
  closeDatabase,
  configureDatabase,
  createNotifier,
  type EventId,
  type JobQueue,
  newId,
  type RunId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { createFlowRouter, noRouting, publish } from '@weir/gateway';
import {
  blankFlowDraft,
  type FlowDraft,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { and, desc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFlow, publishFlow } from '../flows/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { getInvoiceDocument } from './invoice-document';
import { recordInvoice } from './invoices';
import { createWorkspace, type SettingsActor } from './settings';
import { getSpendDashboard, rollupOrgSpend } from './spend';
import {
  checkOrgSpendAlerts,
  createSpendAlert,
  deleteSpendAlert,
  listSpendAlerts,
  setSpendAlertPaused,
  spendAlertTargets,
  updateSpendAlert,
} from './spend-alerts';

const { agentTurns, ledgerEntries, notifications, spendDaily, steps } = schema;
const NOW = new Date('2026-12-08T10:00:00.000Z');
const clock = createFakeClock(NOW.toISOString());
const EVENT = 'guest.checkin.requested';

const quietQueue: JobQueue = {
  send: async () => '1',
  schedule: async () => '1',
  cancelQueued: async () => 0,
};

let counter = 0;

async function signUp(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@spend.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function actorOf(created: SignUpCreated, role = 'owner'): SettingsActor {
  const tenant: TenantCtx = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  return {
    tenant,
    workspace: { id: created.workspaceId },
    role,
    user: { id: created.userId, name: 'Morgan West' },
  };
}

interface Org {
  created: SignUpCreated;
  owner: SettingsActor;
  agentId: AgentId;
  runId: RunId;
}

/** An organisation with one agent (budget £1.00 a day) and one run to hang agent steps on. */
async function setupOrg(name: string): Promise<Org> {
  const created = await signUp(name);
  const owner = actorOf(created);
  // Stored directly: creating an agent through the service needs a connected provider.
  const agentId = newId('ag');
  await withTenant(owner.tenant, (tx) =>
    tx.insert(schema.agents).values({
      id: agentId,
      orgId: created.orgId,
      workspaceId: created.workspaceId,
      name: 'Concierge',
      purpose: 'Answers guests.',
      provider: 'openai',
      model: 'gpt-5-mini',
      systemPrompt: 'You answer guests.',
      temperature: 0.3,
      maxTokens: 2000,
      dailyBudgetPence: 100,
    }),
  );
  const blank = blankFlowDraft({ kind: 'event', name: EVENT });
  const draft: FlowDraft = {
    ...blank,
    nodes: [
      ...blank.nodes,
      {
        id: 'tell',
        type: 'emit',
        name: 'Tell guest',
        x: 400,
        y: 180,
        cfg: { event: 'guest.reply.requested', data: {} },
      },
    ],
    edges: [{ id: 'n1-tell-out', from: 'n1', to: 'tell', port: 'out' }],
  };
  const flow = await createFlow(owner, created.workspaceId, { name: 'Check-in', draft });
  await publishFlow(owner, created.workspaceId, flow.id, { expectedRevision: 1, note: 'First' });
  const result = await publish(
    owner.tenant,
    {
      workspaceId: created.workspaceId,
      name: EVENT,
      data: { reservationId: 'AA-1' },
      source: { kind: 'human', id: created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: created.userId },
    },
    { clock, router: createFlowRouter({ queue: quietQueue }) },
  );
  const runId = result.routed.runIds[0] as RunId | undefined;
  if (!runId) throw new Error('no run');
  return { created, owner, agentId, runId };
}

async function addTurn(
  org: Org,
  at: string,
  action: 'answered' | 'skipped',
  cost: number,
): Promise<void> {
  const published = await publish(
    org.owner.tenant,
    {
      workspaceId: org.created.workspaceId,
      name: 'guest.message.received',
      data: { message: 'Hello' },
      source: { kind: 'human', id: org.created.userId, label: 'Morgan West' },
      principal: { kind: 'session', userId: org.created.userId },
    },
    { clock: { now: () => new Date(at) }, router: noRouting },
  );
  await withTenant(org.owner.tenant, (tx) =>
    tx.insert(agentTurns).values({
      id: newId('turn'),
      orgId: org.created.orgId,
      workspaceId: org.created.workspaceId,
      agentId: org.agentId,
      eventId: published.event.id as EventId,
      correlationId: published.event.correlationId as never,
      status: 'completed',
      action,
      provider: 'openai',
      model: 'gpt-5-mini',
      tokensIn: action === 'skipped' ? 0 : 1000,
      tokensOut: action === 'skipped' ? 0 : 200,
      costMicroPence: cost,
      createdAt: at,
    }),
  );
}

async function addStep(org: Org, at: string, agent: Record<string, unknown>): Promise<void> {
  counter += 1;
  await withTenant(org.owner.tenant, (tx) =>
    tx.insert(steps).values({
      id: newId('stp'),
      orgId: org.created.orgId,
      workspaceId: org.created.workspaceId,
      runId: org.runId,
      nodeId: `a${counter}`,
      name: 'Apply policy',
      type: 'agent',
      status: 'completed',
      startedAt: at,
      endedAt: at,
      agent,
      createdAt: at,
    }),
  );
}

describe('spend', () => {
  let pg: TestPostgres;
  let acme: Org;
  let other: Org;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await setupOrg('Acme Spend');
    other = await setupOrg('Other Spend');
    await addTurn(acme, '2026-12-08T09:00:00.000Z', 'answered', 3_000_000);
    await addTurn(acme, '2026-12-08T09:30:00.000Z', 'skipped', 0);
    await addTurn(acme, '2026-12-07T23:30:00.000Z', 'answered', 2_000_000);
    await addTurn(acme, '2026-11-20T12:00:00.000Z', 'answered', 5_000_000);
    await addStep(acme, '2026-12-08T08:00:00.000Z', {
      agentId: acme.agentId,
      provider: 'openai',
      model: 'gpt-5-mini',
      tokensIn: 500,
      tokensOut: 100,
      costMicroPence: 1_500_000,
    });
    // Scrubbed by retention (D-151): no agent, no cost.
    await addStep(acme, '2026-12-08T08:30:00.000Z', {
      agentId: '[redacted]',
      costMicroPence: '[redacted]',
    });
    await addTurn(other, '2026-12-08T09:00:00.000Z', 'answered', 9_000_000);
  }, 300_000);

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('dashboard and roll-up (D-283)', () => {
    it('adds agent turns and flow agent steps by day, before any roll-up', async () => {
      const dashboard = await getSpendDashboard(
        acme.owner,
        { days: 30, workspaceId: null },
        { clock },
      );
      expect(dashboard).toMatchObject({
        days: 30,
        from: '2026-11-09',
        to: '2026-12-08',
        timeZone: 'Europe/London',
        seriesBy: 'workspace',
      });
      expect(dashboard.totals).toEqual({
        costMicroPence: 11_500_000,
        tokensIn: 3500,
        tokensOut: 700,
        turns: { calls: 3, costMicroPence: 10_000_000 },
        steps: { calls: 1, costMicroPence: 1_500_000 },
      });
      const byDay = Object.fromEntries(dashboard.daily.map((d) => [d.day, d.costMicroPence]));
      expect(byDay['2026-12-08']).toBe(4_500_000);
      expect(byDay['2026-12-07']).toBe(2_000_000);
      expect(byDay['2026-11-20']).toBe(5_000_000);
      expect(dashboard.topAgents).toMatchObject([
        {
          agentId: acme.agentId,
          name: 'Concierge',
          turns: 3,
          steps: 1,
          costMicroPence: 11_500_000,
        },
      ]);
      expect(dashboard.models).toMatchObject([
        { provider: 'openai', model: 'gpt-5-mini', calls: 4, costMicroPence: 11_500_000 },
      ]);
    });

    it('is read by every member and never shows another organisation', async () => {
      const viewer = await getSpendDashboard(
        actorOf(acme.created, 'viewer'),
        { days: 90, workspaceId: null },
        { clock },
      );
      expect(viewer.totals.costMicroPence).toBe(11_500_000);
      expect(viewer.daily).toHaveLength(90);
      const theirs = await getSpendDashboard(
        other.owner,
        { days: 30, workspaceId: null },
        { clock },
      );
      expect(theirs.totals.costMicroPence).toBe(9_000_000);
      // Another organisation's workspace as a filter shows the caller's own organisation.
      const foreign = await getSpendDashboard(
        acme.owner,
        { days: 30, workspaceId: other.created.workspaceId },
        { clock },
      );
      expect(foreign.workspaceId).toBeNull();
      expect(foreign.totals.costMicroPence).toBe(11_500_000);
      await expect(
        getSpendDashboard(acme.owner, { days: 7, workspaceId: null }, { clock }),
      ).rejects.toBeInstanceOf(ValidationFailed);
    });

    it('narrows to one workspace and splits it by agent', async () => {
      const added = await createWorkspace(acme.owner, { name: 'Quiet House', copyPolicies: false });
      const quiet = await getSpendDashboard(
        acme.owner,
        { days: 30, workspaceId: added.id },
        { clock },
      );
      expect(quiet).toMatchObject({ workspaceId: added.id, seriesBy: 'agent', series: [] });
      expect(quiet.totals.costMicroPence).toBe(0);
      const main = await getSpendDashboard(
        acme.owner,
        { days: 30, workspaceId: acme.created.workspaceId },
        { clock },
      );
      expect(main.series).toEqual([{ key: 's0', label: 'Concierge', other: false }]);
      expect(main.totals.costMicroPence).toBe(11_500_000);
    });

    it('rolls up 90 days the first night, then keeps old days when their sources change', async () => {
      const first = await rollupOrgSpend(acme.created.orgId, NOW);
      expect(first).toEqual({ from: '2026-09-10', to: '2026-12-08', rows: 4 });
      const rows = await withTenant(acme.owner.tenant, (tx) =>
        tx
          .select({
            day: spendDaily.day,
            source: spendDaily.source,
            cost: spendDaily.costMicroPence,
          })
          .from(spendDaily)
          .orderBy(spendDaily.day, spendDaily.source),
      );
      expect(rows).toEqual([
        { day: '2026-11-20', source: 'turn', cost: 5_000_000 },
        { day: '2026-12-07', source: 'turn', cost: 2_000_000 },
        { day: '2026-12-08', source: 'step', cost: 1_500_000 },
        { day: '2026-12-08', source: 'turn', cost: 3_000_000 },
      ]);
      // The source rows of an old day change (as retention would scrub a step's cost).
      await pg.psql(
        `update agent_turns set cost_micro_pence = 0 where org_id = '${acme.created.orgId}' and created_at < '2026-12-01'`,
      );
      const again = await rollupOrgSpend(acme.created.orgId, NOW);
      expect(again).toEqual({ from: '2026-12-02', to: '2026-12-08', rows: 3 });
      const dashboard = await getSpendDashboard(
        acme.owner,
        { days: 30, workspaceId: null },
        { clock },
      );
      expect(dashboard.totals.costMicroPence).toBe(11_500_000);
      expect(await rollupOrgSpend('org_nope', NOW)).toBeNull();
    });
  });

  describe('spend alerts (D-284)', () => {
    const notifier = createNotifier([]);

    it('are managed by Owner and Admin only and written to the ledger', async () => {
      const ws = acme.created.workspaceId;
      await expect(
        createSpendAlert(actorOf(acme.created, 'builder'), {
          workspaceId: ws,
          kind: 'daily',
          thresholdPence: 400,
        }),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(
        createSpendAlert(acme.owner, {
          workspaceId: other.created.workspaceId,
          kind: 'daily',
          thresholdPence: 400,
        }),
      ).rejects.toBeInstanceOf(ValidationFailed);
      await expect(
        createSpendAlert(acme.owner, {
          workspaceId: ws,
          agentId: other.agentId,
          kind: 'daily',
          thresholdPence: 400,
        }),
      ).rejects.toBeInstanceOf(ValidationFailed);
      await expect(
        createSpendAlert(acme.owner, { workspaceId: ws, kind: 'budget_percent', percent: 50 }),
      ).rejects.toBeInstanceOf(ValidationFailed);

      const daily = await createSpendAlert(
        acme.owner,
        { workspaceId: ws, kind: 'daily', thresholdPence: 4 },
        { clock },
      );
      expect(daily).toMatchObject({
        kind: 'daily',
        thresholdPence: 4,
        status: 'active',
        condition: 'Daily spend reaches £0.04',
        workspaceName: 'Production',
        agentName: null,
        progress: {
          period: '2026-12-08',
          spentMicroPence: 4_500_000,
          limitPence: 4,
          reached: true,
        },
      });
      const [entry] = await withTenant(acme.owner.tenant, (tx) =>
        tx
          .select()
          .from(ledgerEntries)
          .where(
            and(eq(ledgerEntries.workspaceId, ws), eq(ledgerEntries.type, 'spend_alert.created')),
          )
          .orderBy(desc(ledgerEntries.seq)),
      );
      expect(entry).toMatchObject({
        subject: { kind: 'spend_alert', id: daily.id },
        summary: 'Spend alert added for Production: Daily spend reaches £0.04',
      });
      expect(entry?.summary).not.toContain('Morgan');
      const viewerList = await listSpendAlerts(actorOf(acme.created, 'viewer'), { clock });
      expect(viewerList.rules.map((r) => r.id)).toEqual([daily.id]);
      expect(viewerList.workspaces.find((w) => w.id === ws)?.agents).toEqual([
        { id: acme.agentId, name: 'Concierge', dailyBudgetPence: 100 },
      ]);
      const theirs = await listSpendAlerts(other.owner, { clock });
      expect(theirs.rules).toEqual([]);
      expect(theirs.workspaces.map((w) => w.id)).toEqual([other.created.workspaceId]);
      await deleteSpendAlert(acme.owner, daily.id);
    });

    it('fire once per day or month, again after the condition changes, never when paused', async () => {
      const ws = acme.created.workspaceId;
      const daily = await createSpendAlert(acme.owner, {
        workspaceId: ws,
        kind: 'daily',
        thresholdPence: 4,
      });
      const monthly = await createSpendAlert(acme.owner, {
        workspaceId: ws,
        agentId: acme.agentId,
        kind: 'monthly',
        thresholdPence: 6,
      });
      const share = await createSpendAlert(acme.owner, {
        workspaceId: ws,
        agentId: acme.agentId,
        kind: 'budget_percent',
        percent: 4,
      });
      const tooHigh = await createSpendAlert(acme.owner, {
        workspaceId: ws,
        agentId: acme.agentId,
        kind: 'budget_percent',
        percent: 5,
      });
      expect((await spendAlertTargets()).map((t) => t.orgId)).toContain(acme.created.orgId);

      const fired = await checkOrgSpendAlerts(acme.created.orgId, NOW, { notifier });
      expect(fired.sort()).toEqual([daily.id, monthly.id, share.id].sort());
      expect(await checkOrgSpendAlerts(acme.created.orgId, NOW, { notifier })).toEqual([]);
      const bell = await withTenant({ ...acme.owner.tenant, userId: acme.created.userId }, (tx) =>
        tx
          .select({
            title: notifications.title,
            body: notifications.body,
            href: notifications.href,
          })
          .from(notifications)
          .where(eq(notifications.kind, 'spend_alert'))
          .orderBy(notifications.title, notifications.body),
      );
      expect(bell).toEqual(
        expect.arrayContaining([
          {
            title: 'Spend alert: Production',
            body: 'Spend today reached £0.05. The alert is set at £0.04 a day.',
            href: `settings/billing?alert=${daily.id}`,
          },
          {
            title: 'Spend alert: Concierge',
            body: 'Spend this month reached £0.07. The alert is set at £0.06 a month.',
            href: `settings/billing?alert=${monthly.id}`,
          },
          {
            title: 'Spend alert: Concierge',
            body: 'Spend today reached £0.05, 5% of the £1.00 daily budget. The alert is set at 4%.',
            href: `settings/billing?alert=${share.id}`,
          },
        ]),
      );
      expect(bell).toHaveLength(3);

      // The next day: the daily rules may fire again, the monthly one not.
      const tomorrow = new Date('2026-12-09T10:00:00.000Z');
      await addTurn(acme, '2026-12-09T09:00:00.000Z', 'answered', 4_000_000);
      expect(
        (await checkOrgSpendAlerts(acme.created.orgId, tomorrow, { notifier })).sort(),
      ).toEqual([daily.id, share.id].sort());

      // A changed condition can fire in the same period; a paused rule never fires.
      expect(
        await updateSpendAlert(acme.owner, monthly.id, { kind: 'monthly', thresholdPence: 6 }),
      ).toEqual({ changed: false });
      expect(
        await updateSpendAlert(acme.owner, monthly.id, { kind: 'monthly', thresholdPence: 5 }),
      ).toEqual({ changed: true });
      await expect(
        updateSpendAlert(acme.owner, daily.id, { kind: 'budget_percent', percent: 10 }),
      ).rejects.toBeInstanceOf(ValidationFailed);
      expect(await setSpendAlertPaused(acme.owner, daily.id, true)).toEqual({ changed: true });
      expect(await setSpendAlertPaused(acme.owner, daily.id, true)).toEqual({ changed: false });
      expect(await checkOrgSpendAlerts(acme.created.orgId, tomorrow, { notifier })).toEqual([
        monthly.id,
      ]);
      const types = await withTenant(acme.owner.tenant, (tx) =>
        tx
          .select({ type: ledgerEntries.type, summary: ledgerEntries.summary })
          .from(ledgerEntries)
          .where(eq(ledgerEntries.type, 'spend_alert.updated'))
          .orderBy(ledgerEntries.seq),
      );
      expect(types.map((t) => t.summary)).toEqual([
        'Spend alert for Concierge changed: Monthly spend reaches £0.05',
        'Spend alert for Production paused',
      ]);
      expect(tooHigh.progress?.reached).toBe(false);

      // Another tenant's rule is not found.
      await expect(setSpendAlertPaused(other.owner, daily.id, false)).rejects.toBeInstanceOf(
        NotFound,
      );
      await expect(deleteSpendAlert(other.owner, monthly.id)).rejects.toBeInstanceOf(NotFound);
      await expect(deleteSpendAlert(acme.owner, 'spa_nope')).rejects.toBeInstanceOf(NotFound);
      await deleteSpendAlert(acme.owner, monthly.id);
      expect((await listSpendAlerts(acme.owner)).rules.map((r) => r.id)).not.toContain(monthly.id);
    });
  });

  describe('invoice download (D-285)', () => {
    it('draws the stored invoice as a PDF for Owner and Admin only', async () => {
      await recordInvoice({
        orgId: acme.created.orgId,
        number: 'INV-2026-077',
        amountPence: 120_000,
        periodStart: '2026-11-01',
        periodEnd: '2026-11-30',
        issuedAt: '2026-12-02T09:00:00Z',
        status: 'issued',
      });
      const doc = await getInvoiceDocument(acme.owner, 'INV-2026-077', { clock });
      expect(doc.fileName).toBe('weir-invoice-INV-2026-077.pdf');
      expect(doc.contentType).toBe('application/pdf');
      const text = new TextDecoder('latin1').decode(doc.body);
      expect(text.startsWith('%PDF-1.4')).toBe(true);
      expect(text).toContain('(Acme Spend)');
      expect(text).toContain('(Weir subscription, 1 November 2026 to 30 November 2026)');
      await expect(
        getInvoiceDocument(actorOf(acme.created, 'builder'), 'INV-2026-077'),
      ).rejects.toBeInstanceOf(Forbidden);
      await expect(getInvoiceDocument(other.owner, 'INV-2026-077')).rejects.toBeInstanceOf(
        NotFound,
      );
      await expect(getInvoiceDocument(acme.owner, '../etc')).rejects.toBeInstanceOf(NotFound);
    });
  });
});
