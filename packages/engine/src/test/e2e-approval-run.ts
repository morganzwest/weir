// Console E2E fixture (T4.2, apps/console/e2e/approvals.spec.ts): the prototype agents in the given
// workspace, a published early check-in flow whose agent step recommends through the real agent
// step handler (the scripted fake model answers), then a "Duty manager sign-off" approval step
// (SLA 15 min) with a step on each port. Each run is parked at the approval through the real
// gateway, router and advancer, so the Approvals page shows what the engine stored. Deciding in
// the console hands the run to the real engine of the E2E stack, which completes the approval step
// and runs the condition step after it (no sandbox or network involved).
//
// `node --import tsx src/test/e2e-approval-run.ts <orgId> <workspaceId> <userId> [count]`; prints
// one `<approvalId> <runId>` line per run, oldest first; a second call adds runs to the same flow. Needs DATABASE_URL. Test-only: never part
// of the engine build.

import {
  type AgentActor,
  type ContractActor,
  seedSampleAgents,
  seedSampleContracts,
} from '@weir/core';
import {
  closeDatabase,
  listPricedModels,
  type OrgId,
  schema,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { fakeModelAdapter, priceBookFrom } from '@weir/providers';
import { createFakeClock, jsonReply, scriptedProviders } from '@weir/testing';
import { and, eq } from 'drizzle-orm';
import { storedAgentStepSetup } from '../agent/step-setup';
import { createAgentStepHandler } from '../handlers/agent';
import { createKnowledgeRetriever } from '../knowledge-retrieval';
import type { HandlerRegistry } from '../types';
import { drain, FakeQueue, linearFlow, publishFlow, type Tenant, trigger } from './harness';

const [orgId, ws, userId, rawCount] = process.argv.slice(2) as [OrgId, WorkspaceId, UserId, string];
if (!orgId || !ws || !userId) {
  process.stderr.write('usage: e2e-approval-run.ts <orgId> <workspaceId> <userId> [count]\n');
  process.exit(1);
}
const count = Math.min(10, Math.max(1, Number(rawCount ?? 1) || 1));

const GUESTS = [
  ['Amelia Hart', 'AA-24811', '11:00'],
  ['Oliver Bennett', 'AA-24812', '12:30'],
  ['Sofia Rossi', 'AA-24813', '10:15'],
  ['Noah Clarke', 'AA-24814', '09:45'],
] as const;

const tenant: Tenant = {
  orgId,
  userId,
  ws,
  ctx: { orgId, workspaceIds: [ws], userId, actor: { kind: 'human', id: userId, label: 'E2E' } },
};

// Runs start a little in the past, a minute apart, so "oldest first" is well defined.
const clock = createFakeClock(Date.now() - (count + 1) * 60_000);

try {
  const actor = { tenant: tenant.ctx, role: 'owner' } as AgentActor & ContractActor;
  const contracts = await seedSampleContracts(actor, ws, 'arvel');
  const agents = await seedSampleAgents(actor, ws, 'arvel', contracts);
  const ops = agents.find((a) => a.key === 'ops');
  if (!ops) throw new Error('Operations Policy was not seeded.');

  const definition = linearFlow(
    [
      {
        id: 'decide',
        name: 'Apply early check-in policy',
        type: 'agent',
        cfg: {
          agentId: ops.agentId,
          instruction: 'Decide the early check-in request using the policy.',
          decisions: ['approve_free', 'approve_with_fee', 'needs_review'],
        },
      },
      {
        id: 'signoff',
        name: 'Duty manager sign-off',
        type: 'approval',
        cfg: {
          title: 'Early check-in for {{ event.data.guestName }}',
          role: 'approver',
          sla: 'PT15M',
        },
      },
      {
        id: 'confirm',
        name: 'Confirm early arrival',
        type: 'condition',
        cfg: { stepNodeId: 'signoff', field: 'decision', op: 'eq', value: 'approved' },
      },
      {
        id: 'decline',
        name: 'Offer standard check-in',
        type: 'condition',
        cfg: { stepNodeId: 'signoff', field: 'decision', op: 'eq', value: 'rejected' },
      },
    ],
    { retries: 0 },
    [
      { from: 'trigger', to: 'decide', port: 'out' },
      { from: 'decide', to: 'signoff', port: 'out' },
      { from: 'signoff', to: 'confirm', port: 'approved' },
      { from: 'signoff', to: 'decline', port: 'rejected' },
    ],
  );

  const providers = scriptedProviders(
    Array.from({ length: count }, () =>
      jsonReply(
        {
          decision: 'needs_review',
          reason:
            'Housekeeping has not confirmed the apartment is ready. Early check-in before 12:00 needs the duty manager.',
          text: 'Thanks, we are checking with the duty manager.',
        },
        { in: 1800, out: 120 },
      ),
    ),
    { prices: priceBookFrom(await listPricedModels()) },
  );
  const queue = new FakeQueue(clock);
  const handlers: HandlerRegistry = {
    agent: createAgentStepHandler({
      load: storedAgentStepSetup(),
      keys: { resolve: async () => null },
      adapters: (provider) => providers.adapters[provider],
      fakeProviders: true,
      retriever: createKnowledgeRetriever({
        keys: { resolve: async () => null },
        adapters: (provider) => fakeModelAdapter(provider),
        fakeProviders: true,
      }),
    }),
  };

  // A second call adds runs to the flow the first one published (the live E2E).
  const [existing] = await withTenant(tenant.ctx, (tx) =>
    tx
      .select({ id: schema.flows.id })
      .from(schema.flows)
      .where(and(eq(schema.flows.workspaceId, ws), eq(schema.flows.name, 'Early check-in'))),
  );
  if (!existing) await publishFlow(tenant, definition, { name: 'Early check-in' });
  const offset = Number(process.env.E2E_GUEST_OFFSET ?? 0) || 0;
  for (let i = 0; i < count; i += 1) {
    const [guest, reservationId, requestedTime] = GUESTS[(i + offset) % GUESTS.length] ?? GUESTS[0];
    const [runId] = await trigger(tenant, clock, queue, {
      reservationId,
      guestName: guest,
      requestedTime,
      reason: 'Arriving on an early train',
    });
    if (!runId) throw new Error('The trigger event started no run.');
    // Works the run until it parks at the approval (the SLA job stays in the fake queue).
    await drain(queue, clock, { clock, random: () => 0.5, handlers, queue });
    const [approval] = await withTenant(tenant.ctx, (tx) =>
      tx
        .select({ id: schema.approvals.id })
        .from(schema.approvals)
        .where(eq(schema.approvals.runId, runId)),
    );
    if (!approval) throw new Error('The run did not park at the approval.');
    process.stdout.write(`${approval.id} ${runId}\n`);
    clock.advance(60_000);
  }
} finally {
  await closeDatabase();
}
