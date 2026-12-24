// The Jev service against the real migrations and roles (D-256, D-257): create with rules that may
// only name subscribed events and granted contracts, rules saved with before and after on the
// ledger, the access set guarded by the rules, pause and activate without a provider, the kind
// kept apart from model-driven agents in the reads, delete, role checks and tenant isolation.

import { closeDatabase, configureDatabase, runMigrations, schema, withTenant } from '@weir/db';
import { verify } from '@weir/ledger';
import {
  Forbidden,
  JEV_COPY,
  type JevRulesInput,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedSampleContracts } from '../contracts/sample-contracts';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { setUpJevForTests } from '../test/jev';
import type { AgentActor } from './access';
import {
  activateJev,
  createJev,
  getAgentKind,
  getJev,
  getJevPage,
  listJevRows,
  pauseJev,
  setJevAccess,
  updateJev,
} from './jev';
import { deleteAgent } from './manage';
import { getAgent, getAgentActivity, listAgentRows } from './query';

const { ledgerEntries } = schema;
const hashPassword = async (password: string) => `test-hash:${password.length}`;
const MESSAGE = 'guest.message.received';
const ISSUE = 'guest.issue.report';

let pg: TestPostgres;
beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});
afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@jev.example`,
      password: 'correct horse battery staple',
      organisationName: `Jev ${counter}`,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

const actorOf = (created: SignUpCreated, role = 'owner'): AgentActor => ({
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'human', id: created.userId, label: 'Morgan West' },
  },
  role,
});

async function ledgerOf(created: SignUpCreated, agentId: string) {
  const rows = await withTenant(actorOf(created).tenant, (tx) =>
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
  return rows.filter((r) => r.subject.id === agentId);
}

const RULES: JevRulesInput = {
  rules: [
    {
      id: 'fault',
      name: 'Heating fault',
      event: MESSAGE,
      match: 'all',
      conditions: [{ field: 'message', op: 'contains', value: 'heating', ignoreCase: true }],
      action: {
        kind: 'contract',
        contract: ISSUE,
        fields: {
          reservationId: '{{ event.data.reservationId }}',
          unit: '{{ event.data.unit }}',
          category: 'heating',
          description: '{{ event.data.message }}',
          conversationId: '{{ event.data.conversationId }}',
        },
      },
    },
    {
      id: 'wifi',
      name: 'Wi-fi',
      match: 'any',
      conditions: [{ field: 'message', op: 'matches', value: 'wi-?fi', ignoreCase: true }],
      action: { kind: 'reply', text: 'The wi-fi code is on the card in {{ event.data.unit }}.' },
    },
  ],
  otherwise: { kind: 'nothing' },
};

async function seeded() {
  const created = await signUp();
  const actor = actorOf(created);
  // D-307: a Jev needs the Jev engine set up in Model providers.
  await setUpJevForTests(actor);
  const contracts = await seedSampleContracts(actor as never, created.workspaceId, 'arvel');
  const issue = contracts.find((c) => c.key === 'issue');
  if (!issue) throw new Error('guest.issue.report was not seeded');
  return { created, actor, issueId: issue.contractId as string };
}

describe('Jev service (D-256, D-257)', () => {
  it('creates a Jev with rules, subscriptions and grants, and writes agent.created', async () => {
    const { created, actor, issueId } = await seeded();
    const jev = await createJev(actor, created.workspaceId, {
      name: 'Front desk rules',
      purpose: 'Answers simple questions',
      subscribes: [MESSAGE],
      contractIds: [issueId],
      rules: RULES,
    });
    expect(jev).toMatchObject({
      kind: 'jev',
      name: 'Front desk rules',
      status: 'active',
      subscribes: [MESSAGE],
      contracts: [{ id: issueId, name: ISSUE }],
    });
    expect(jev.rules.rules.map((r) => r.id)).toEqual(['fault', 'wifi']);
    expect(await getAgentKind(actor, created.workspaceId, jev.id)).toBe('jev');

    // Kept apart from model-driven agents.
    await expect(getAgent(actor, created.workspaceId, jev.id)).rejects.toBeInstanceOf(NotFound);
    expect((await listAgentRows(actor, created.workspaceId)).some((a) => a.id === jev.id)).toBe(
      false,
    );
    const rows = await listJevRows(actor, created.workspaceId);
    expect(rows.map((r) => [r.name, r.usage.turnsToday])).toEqual([['Front desk rules', 0]]);
    const page = await getJevPage(actor, created.workspaceId, jev.id);
    expect(page.contracts.find((c) => c.name === ISSUE)?.fields.length).toBeGreaterThan(0);
    expect((await getAgentActivity(actor, created.workspaceId, jev.id)).turns).toEqual([]);

    const ledger = await ledgerOf(created, jev.id);
    expect(ledger.map((l) => [l.type, l.summary])).toEqual([
      ['agent.created', 'Front desk rules created as a Jev with 2 rules'],
    ]);
    expect(ledger[0]?.payload).toMatchObject({
      kind: 'jev',
      subscribes: [MESSAGE],
      contracts: [{ id: issueId, name: ISSUE }],
      rules: { rules: [{ id: 'fault' }, { id: 'wifi' }], otherwise: { kind: 'nothing' } },
    });
    expect((await verify(actor.tenant, created.workspaceId, { record: false })).ok).toBe(true);
  });

  it('refuses rules that name an event it does not listen to or a contract it is not granted', async () => {
    const { created, actor, issueId } = await seeded();
    await expect(
      createJev(actor, created.workspaceId, {
        name: 'No events',
        subscribes: [],
        contractIds: [issueId],
        rules: RULES,
      }),
    ).rejects.toMatchObject({
      issues: [{ path: 'rules.rules.0.event', message: JEV_COPY.eventNotSubscribed(MESSAGE) }],
    });
    await expect(
      createJev(actor, created.workspaceId, {
        name: 'No grants',
        subscribes: [MESSAGE],
        contractIds: [],
        rules: RULES,
      }),
    ).rejects.toMatchObject({
      issues: [
        { path: 'rules.rules.0.action.contract', message: JEV_COPY.contractNotGranted(ISSUE) },
      ],
    });
    const unknownField: JevRulesInput = {
      rules: [
        {
          id: 'x',
          name: 'Unknown field',
          match: 'all',
          conditions: [],
          action: {
            kind: 'contract',
            contract: ISSUE,
            fields: {
              reservationId: 'r',
              unit: 'u',
              category: 'other',
              description: 'd',
              conversationId: 'c',
              room: 'x',
            },
          },
        },
      ],
      otherwise: null,
    };
    await expect(
      createJev(actor, created.workspaceId, {
        name: 'Unknown field',
        subscribes: [MESSAGE],
        contractIds: [issueId],
        rules: unknownField,
      }),
    ).rejects.toBeInstanceOf(ValidationFailed);
  });

  it('saves rules with before and after, and guards the access set by the rules', async () => {
    const { created, actor, issueId } = await seeded();
    const jev = await createJev(actor, created.workspaceId, {
      name: 'Front desk rules',
      subscribes: [MESSAGE],
      contractIds: [issueId],
      rules: RULES,
    });
    const next = await updateJev(actor, created.workspaceId, jev.id, {
      expectedUpdatedAt: jev.updatedAt,
      name: 'Front desk rules',
      purpose: jev.purpose,
      rules: { rules: [RULES.rules[1] as JevRulesInput['rules'][number]], otherwise: null },
    });
    expect(next.rules.rules.map((r) => r.id)).toEqual(['wifi']);
    // The same rules again write nothing.
    await updateJev(actor, created.workspaceId, jev.id, {
      expectedUpdatedAt: next.updatedAt,
      name: next.name,
      purpose: next.purpose,
      rules: next.rules,
    });
    const updated = (await ledgerOf(created, jev.id)).filter((l) => l.type === 'agent.updated');
    expect(updated).toHaveLength(1);
    expect(updated[0]?.summary).toBe('Front desk rules rules updated (1 rule)');
    expect(updated[0]?.payload).toMatchObject({
      kind: 'jev',
      before: { rules: { rules: [{ id: 'fault' }, { id: 'wifi' }] } },
      after: { rules: { rules: [{ id: 'wifi' }], otherwise: null } },
    });

    // The remaining rule names no event and calls no contract, so both can go now.
    const withEvent = await updateJev(actor, created.workspaceId, jev.id, {
      expectedUpdatedAt: next.updatedAt,
      name: next.name,
      purpose: next.purpose,
      rules: RULES,
    });
    await expect(
      setJevAccess(actor, created.workspaceId, jev.id, {
        expectedUpdatedAt: withEvent.updatedAt,
        contractIds: [issueId],
        subscribes: [],
      }),
    ).rejects.toMatchObject({
      issues: [{ path: 'subscribes', message: JEV_COPY.unsubscribeUsed(MESSAGE, 'Heating fault') }],
    });
    await expect(
      setJevAccess(actor, created.workspaceId, jev.id, {
        expectedUpdatedAt: withEvent.updatedAt,
        contractIds: [],
        subscribes: [MESSAGE],
      }),
    ).rejects.toMatchObject({
      issues: [{ path: 'contractIds', message: JEV_COPY.revokeUsed(ISSUE, 'Heating fault') }],
    });
    const more = await setJevAccess(actor, created.workspaceId, jev.id, {
      expectedUpdatedAt: withEvent.updatedAt,
      contractIds: [issueId],
      subscribes: [MESSAGE, 'guest.checkout.requested'],
    });
    expect(more.subscribes.sort()).toEqual(['guest.checkout.requested', MESSAGE].sort());
  });

  it('pauses and activates without a provider, and deletes like any agent', async () => {
    const { created, actor } = await seeded();
    const jev = await createJev(actor, created.workspaceId, { name: 'Quiet', subscribes: [] });
    expect((await pauseJev(actor, created.workspaceId, jev.id)).status).toBe('paused');
    expect((await activateJev(actor, created.workspaceId, jev.id)).status).toBe('active');
    const ledger = await ledgerOf(created, jev.id);
    expect(ledger.map((l) => [l.type, l.payload])).toEqual([
      ['agent.created', expect.anything()],
      ['agent.paused', { kind: 'jev' }],
      ['agent.activated', { kind: 'jev' }],
    ]);
    await deleteAgent(actor, created.workspaceId, jev.id, { confirmName: 'Quiet' });
    await expect(getJev(actor, created.workspaceId, jev.id)).rejects.toBeInstanceOf(NotFound);
  });

  it('needs agents:write to change a Jev, and never reaches another tenant', async () => {
    const a = await seeded();
    const b = await seeded();
    const jev = await createJev(a.actor, a.created.workspaceId, { name: 'Ours', subscribes: [] });
    await expect(
      createJev(actorOf(a.created, 'viewer'), a.created.workspaceId, { name: 'Nope' }),
    ).rejects.toBeInstanceOf(Forbidden);
    await expect(getJev(b.actor, b.created.workspaceId, jev.id)).rejects.toBeInstanceOf(NotFound);
    await expect(getJev(b.actor, a.created.workspaceId, jev.id)).rejects.toBeInstanceOf(NotFound);
    await expect(pauseJev(b.actor, b.created.workspaceId, jev.id)).rejects.toBeInstanceOf(NotFound);
    expect(await listJevRows(b.actor, b.created.workspaceId)).toEqual([]);
  });
});
