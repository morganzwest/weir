// Aircall actions as connector tools (D-351) against the real migrations: an action turned on in
// @weir/core is found behind its contract and run by the `mcp` step with the side-effect key, so a
// retried note finds what the first attempt wrote; test runs do not call Aircall; an insight card
// whose answer was lost is not repeated. Aircall is a fake behind an injected fetch.

import { randomBytes } from 'node:crypto';
import {
  createAircallConnection,
  type IntegrationActor,
  signUpOwner,
  updateAircallAction,
} from '@weir/core';
import {
  type AircallConnectionId,
  closeDatabase,
  configureDatabase,
  runMigrations,
  type TenantCtx,
} from '@weir/db';
import type { FetchLike } from '@weir/integrations';
import { aircallActionInputSchema, type FlowNodeOf, signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storedConnectorTools } from './connectors/mcp-tools';
import { createMcpHandler } from './handlers/mcp';
import { runContext, stepDeps } from './test/handler-context';

const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Aircall's ping, company, webhooks, calls and insight cards in memory. */
function fakeAircall() {
  const state = { comments: [] as string[], posts: 0, cards: 0 };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    const path = url.pathname;
    if (!new Headers(init.headers).get('authorization')?.startsWith('Basic ')) return json(403, {});
    if (path === '/v1/ping') return json(200, { ping: 'pong' });
    if (path === '/v1/company') return json(200, { company: { name: 'Arvel' } });
    if (path === '/v1/webhooks') {
      return json(201, {
        webhook: { webhook_id: 'c2501111-8a69-4342-bb34-000000000001', token: 't' },
      });
    }
    if (init.method === 'GET' && path === '/v1/calls/812') {
      return json(200, {
        call: { id: 812, comments: state.comments.map((content) => ({ content })) },
      });
    }
    if (init.method === 'POST' && path === '/v1/calls/812/comments') {
      const body = JSON.parse(String(init.body)) as { content: string };
      state.posts += 1;
      state.comments.push(body.content);
      // The answer is lost the first time: the step fails after Aircall stored the note.
      return state.posts === 1 ? json(503, {}) : json(201, {});
    }
    if (init.method === 'POST' && path === '/v1/calls/812/insight_cards') {
      state.cards += 1;
      return json(503, {});
    }
    return json(404, {});
  };
  return { state, fetch };
}

let pg: TestPostgres;
let actor: IntegrationActor;
let tenant: TenantCtx;
let connectionId: AircallConnectionId;
const aircall = fakeAircall();
const tools = storedConnectorTools({ vault, aircall: { fetch: aircall.fetch } });

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  const created = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: 'owner@aircall-actions.example',
      password: 'correct horse battery staple',
      organisationName: 'Arvel calls',
      terms: true,
    }),
    { hashPassword: async (p: string) => `test-hash:${p.length}` },
  );
  if (created.kind !== 'created') throw new Error('sign-up failed');
  tenant = {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  };
  actor = { tenant, role: 'owner' };
  const connection = await createAircallConnection(
    actor,
    created.workspaceId,
    { name: 'Reservations', apiId: 'api-id', apiToken: 'api-token' },
    { vault, hooksBaseUrl: null, fetch: aircall.fetch },
  );
  connectionId = connection.id as AircallConnectionId;
  for (const action of ['comment_call', 'insight_card'] as const) {
    await updateAircallAction(actor, created.workspaceId, connectionId, action, { enabled: true });
  }
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

const workspaceId = () => tenant.workspaceIds[0] as string;

function step(action: 'comment_call' | 'insight_card', args: Record<string, unknown>) {
  return {
    id: 'n4',
    type: 'mcp',
    name: 'Note on the call',
    x: 0,
    y: 0,
    cfg: {
      contract: `aircall.${action}`,
      args,
      inputSchema: aircallActionInputSchema('aircall', action) as never,
    },
  } as FlowNodeOf<'mcp'>;
}

function contextOf(test = false) {
  const base = runContext({ data: { callId: '812' }, test });
  return {
    ...base,
    run: { ...base.run, orgId: tenant.orgId, workspaceId: workspaceId() as never },
  };
}

describe('Aircall actions in the engine (D-351)', () => {
  it('resolves an action that is on behind its contract', async () => {
    const tool = await tools.resolve(
      { orgId: tenant.orgId, workspaceId: workspaceId() as never },
      'aircall.comment_call',
    );
    expect(tool).toMatchObject({
      kind: 'aircall',
      action: 'comment_call',
      connectionId,
      needsApproval: false,
      annotations: { readOnlyHint: false, idempotentHint: true },
    });
    expect(
      await tools.resolve(
        { orgId: tenant.orgId, workspaceId: workspaceId() as never },
        'aircall.tag_call',
      ),
    ).toBeNull();
  });

  it('does not call Aircall in a test run', async () => {
    const handler = createMcpHandler({ tools });
    const outcome = await handler.run(
      step('comment_call', { call: '{{ event.data.callId }}', note: 'Called back' }),
      contextOf(true),
      stepDeps(),
    );
    expect(outcome).toMatchObject({ kind: 'completed', output: { dryRun: true } });
    expect(aircall.state.posts).toBe(0);
  });

  it('writes a note once across a retry whose first answer was lost', async () => {
    const handler = createMcpHandler({ tools });
    const context = contextOf();
    const node = step('comment_call', { call: '{{ event.data.callId }}', note: 'Called back' });
    const first = await handler.run(
      node,
      context,
      stepDeps({ idempotencyKey: `${context.run.id}:n4:1`, attempt: 1 }),
    );
    expect(first).toMatchObject({ kind: 'failed', retryable: true });
    const retry = await handler.run(
      node,
      context,
      stepDeps({ idempotencyKey: `${context.run.id}:n4:2`, attempt: 2 }),
    );
    expect(retry).toMatchObject({ kind: 'completed', output: { callId: '812', added: false } });
    expect(aircall.state.posts).toBe(1);
    expect(aircall.state.comments[0]).toMatch(/Weir ref [0-9a-f]{16}$/);
  });

  it('does not repeat an insight card whose answer was lost', async () => {
    const handler = createMcpHandler({ tools });
    const context = contextOf();
    const outcome = await handler.run(
      step('insight_card', { call: '812', title: 'Returning guest' }),
      context,
      stepDeps({ idempotencyKey: `${context.run.id}:n5:1`, attempt: 1 }),
    );
    expect(outcome).toMatchObject({ kind: 'failed', retryable: false });
    expect(aircall.state.cards).toBe(1);
  });
});
