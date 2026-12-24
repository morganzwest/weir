// Load and chaos test tenant (BUILD_PLAN T8.3, NFR-01, NFR-02, NFR-04, D-181): a "Load test"
// workspace in the reference organisation with the flows the k6 scripts and the chaos script in
// infra/load drive, guardrails raised to the measured rate, and one API key. Used only by
// `pnpm --filter @weir/core load:setup` against a disposable stack (infra/load/run.mjs).
//
// Everything goes through the domain services as the owner (createWorkspace, updatePolicies,
// createFlow and publishFlow, createApiKey), so permissions, validation and ledger entries are the
// same as in the console. Safe to run again: an existing workspace and its flows are reused and a
// new key is minted.

import {
  flows,
  members,
  type OrgId,
  organisations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
  workspaces,
} from '@weir/db';
import type { ApiKeyScope, PolicySettings } from '@weir/schemas';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { createApiKey } from '../api-keys/manage';
import { createFlow, publishFlow } from '../flows/manage';
import { getPolicySettings, updatePolicies } from '../guardrails/guardrails';
import { createWorkspace } from '../settings/settings';

const LOAD_WORKSPACE_NAME = 'Load test';

/** Event names the k6 scripts and the chaos script publish (infra/load). */
export const LOAD_EVENTS = {
  /** NFR-01: no flow subscribes, so the measurement is the gateway alone. */
  gateway: 'load.gateway.ping',
  /** NFR-02: a four-step chain, to measure checkpoint to next step start. */
  chain: 'load.chain.requested',
  /** NFR-04 chaos: five steps around a 20 s delay, long enough for kills to land mid-run. */
  chaos: 'load.chaos.requested',
} as const;

/**
 * Guardrails for the load workspace. NFR-01 is 50 events/s (3,000 a minute) from one key; the
 * D-05 defaults (600 a minute per workspace, 300 per source) would refuse most of it, so the test
 * raises both to the policy maximum, as an operator would for a high-volume integration.
 */
export const LOAD_POLICY: Pick<PolicySettings, 'rateLimit' | 'sourceRateLimit'> = {
  rateLimit: 6000,
  sourceRateLimit: 6000,
};

const KEY_SCOPES: ApiKeyScope[] = ['events:write', 'runs:read', 'ledger:read'];

interface LoadFlowFile {
  name: string;
  description: string;
  definition: unknown;
}

const settings = (concurrency: number) => ({
  retries: 3,
  timeoutMinutes: 15,
  concurrency,
  idempotency: '{{ event.id }}',
});

const trigger = (name: string) => ({
  id: 'n1',
  type: 'trigger',
  name: `Event: ${name}`,
  x: 400,
  y: 40,
  cfg: { kind: 'event', name },
});

const chain = (ids: string[]) =>
  ids.slice(1).map((to, i) => ({ id: `${ids[i]}-${to}-out`, from: ids[i], to, port: 'out' }));

const lookUp = (id: string, name: string, y: number) => ({
  id,
  type: 'record',
  name,
  x: 400,
  y,
  cfg: { connector: 'pms', op: 'get', object: 'reservation', key: '{{ event.data.ref }}' },
});

const compute = (id: string, name: string, y: number) => ({
  id,
  type: 'code',
  name,
  x: 400,
  y,
  cfg: {
    source:
      'export default async ({ event }) => {\n  const n = Number(event.data.n ?? 0);\n  return { n, square: n * n };\n};\n',
    timeoutMs: 5000,
  },
});

const branch = (id: string, stepNodeId: string, y: number) => ({
  id,
  type: 'condition',
  name: 'Square is set',
  x: 400,
  y,
  cfg: { stepNodeId, field: 'square', op: 'neq', value: 'none' },
});

/** The flows of the load workspace; concurrency covers the chaos script's 200 runs at once. */
export const LOAD_FLOWS: readonly LoadFlowFile[] = [
  {
    name: 'Load: step chain',
    description:
      'T8.3 NFR-02: four steps in a row, so each run has three checkpoint to start gaps.',
    definition: {
      schemaVersion: 1,
      trigger: { kind: 'event', name: LOAD_EVENTS.chain },
      settings: settings(1000),
      nodes: [
        trigger(LOAD_EVENTS.chain),
        lookUp('n2', 'Look up reservation', 180),
        compute('n3', 'Compute', 320),
        branch('n4', 'n3', 460),
        lookUp('n5', 'Look up again', 600),
      ],
      edges: [
        ...chain(['n1', 'n2', 'n3', 'n4']),
        { id: 'n4-n5-true', from: 'n4', to: 'n5', port: 'true' },
      ],
    },
  },
  {
    name: 'Load: chaos',
    description:
      'T8.3 NFR-04: five steps around a 20 second delay, so engine kills land on running, sleeping and waking steps.',
    definition: {
      schemaVersion: 1,
      trigger: { kind: 'event', name: LOAD_EVENTS.chaos },
      settings: settings(1000),
      nodes: [
        trigger(LOAD_EVENTS.chaos),
        lookUp('n2', 'Look up reservation', 180),
        compute('n3', 'Compute', 320),
        { id: 'n4', type: 'delay', name: 'Wait', x: 400, y: 460, cfg: { duration: '20s' } },
        compute('n5', 'Compute again', 600),
        lookUp('n6', 'Look up again', 740),
      ],
      edges: chain(['n1', 'n2', 'n3', 'n4', 'n5', 'n6']),
    },
  },
];

/** Step nodes per run of each flow (the trigger has no step), for the chaos verdict. */
export const LOAD_STEP_COUNTS = { chain: 4, chaos: 5 } as const;

export interface LoadSetupResult {
  orgId: OrgId;
  workspaceId: WorkspaceId;
  flows: { name: string; flowId: string; created: boolean }[];
  apiKeyId: string;
  apiKey: string;
}

class LoadSetupError extends Error {
  override name = 'LoadSetupError';
}

const ACTOR_PROBE = { kind: 'system', id: 'load-setup', label: 'Load test setup' };

async function owner(email: string) {
  // users has no RLS (D-81); a probe tenant reads only the users row.
  const probe: TenantCtx = {
    orgId: 'org_00000000000000000000000000' as OrgId,
    workspaceIds: [],
    actor: ACTOR_PROBE,
  };
  const [user] = await withTenant(probe, (tx) =>
    tx
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.email, email))
      .limit(1),
  );
  if (!user) throw new LoadSetupError('No user has that email address.');
  const actor = { kind: 'user', id: user.id, label: user.name };
  const [membership] = await withUser({ userId: user.id as UserId, actor }, (tx) =>
    tx
      .select({
        role: members.role,
        orgId: organisations.id,
        primaryWorkspaceId: organisations.primaryWorkspaceId,
      })
      .from(members)
      .innerJoin(organisations, eq(organisations.id, members.orgId))
      .where(and(eq(members.userId, user.id), eq(members.status, 'active')))
      .orderBy(asc(members.createdAt))
      .limit(1),
  );
  if (!membership?.primaryWorkspaceId) {
    throw new LoadSetupError('That user is not an active member of an organisation.');
  }
  return {
    user: { id: user.id, name: user.name },
    actor,
    role: membership.role,
    orgId: membership.orgId as OrgId,
    primaryWorkspaceId: membership.primaryWorkspaceId as WorkspaceId,
  };
}

/** Creates or reuses the load workspace, its flows and guardrails, and mints a key. */
export async function seedLoadTest(input: { ownerEmail: string }): Promise<LoadSetupResult> {
  const who = await owner(input.ownerEmail);
  const orgTenant: TenantCtx = {
    orgId: who.orgId,
    workspaceIds: [],
    userId: who.user.id as UserId,
    actor: who.actor,
  };
  const [existing] = await withTenant(orgTenant, (tx) =>
    tx
      .select({ id: workspaces.id })
      .from(workspaces)
      .where(and(eq(workspaces.orgId, who.orgId), eq(workspaces.name, LOAD_WORKSPACE_NAME))),
  );
  const workspaceId =
    (existing?.id as WorkspaceId | undefined) ??
    (
      await createWorkspace(
        {
          tenant: { ...orgTenant, workspaceIds: [who.primaryWorkspaceId] },
          workspace: { id: who.primaryWorkspaceId },
          role: who.role,
          user: who.user,
        },
        {
          name: LOAD_WORKSPACE_NAME,
          description: 'Load and chaos tests (T8.3)',
          copyPolicies: false,
        },
      )
    ).id;

  const tenant: TenantCtx = { ...orgTenant, workspaceIds: [workspaceId] };
  const guardrails = { tenant, workspace: { id: workspaceId }, role: who.role, user: who.user };
  const current = await getPolicySettings(guardrails);
  await updatePolicies(guardrails, {
    expectedUpdatedAt: current.updatedAt,
    settings: { ...current.settings, ...LOAD_POLICY },
  });

  const flowActor = { tenant, role: who.role };
  const seeded: LoadSetupResult['flows'] = [];
  for (const file of LOAD_FLOWS) {
    const [found] = await withTenant(tenant, (tx) =>
      tx
        .select({ id: flows.id })
        .from(flows)
        .where(
          and(
            eq(flows.workspaceId, workspaceId),
            eq(flows.name, file.name),
            isNull(flows.deletedAt),
          ),
        ),
    );
    if (found) {
      seeded.push({ name: file.name, flowId: found.id, created: false });
      continue;
    }
    const flow = await createFlow(flowActor, workspaceId, {
      name: file.name,
      description: file.description,
      draft: file.definition as Parameters<typeof createFlow>[2]['draft'],
    });
    await publishFlow(flowActor, workspaceId, flow.id, {
      expectedRevision: flow.draftRevision,
      note: 'Load test flow (T8.3)',
    });
    seeded.push({ name: file.name, flowId: flow.id, created: true });
  }

  const key = await createApiKey(flowActor, workspaceId, {
    name: `Load test ${new Date().toISOString().slice(0, 19)}`,
    scopes: KEY_SCOPES,
    expiresInDays: 30,
    contractNames: null,
  });
  return {
    orgId: who.orgId,
    workspaceId,
    flows: seeded,
    apiKeyId: key.key.id,
    apiKey: key.secret,
  };
}
