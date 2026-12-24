// Live stream services against the real migrations and RLS (T1.7, SEC-01, D-90): the ledger
// change feed per workspace, its tenant isolation, which workspaces a session may stream, and the
// key re-check open streams rely on.

import { closeDatabase, configureDatabase, newId, runMigrations } from '@weir/db';
import { publish } from '@weir/gateway';
import { signUpSchema } from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type AuthenticatedApiKey,
  apiKeyRequestContext,
  authenticateApiKey,
} from '../api-keys/authenticate';
import { createApiKey, revokeApiKey } from '../api-keys/manage';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { isApiKeyUsable, resolveLiveWorkspace } from './access';
import { liveChangesAfter, liveHead } from './changes';

const deps = { hashPassword: async (password: string) => `test-hash:${password.length}` };
const clock = { now: () => new Date() };

let counter = 0;
async function newOwner(organisationName: string): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `live${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    deps,
  );
  if (result.kind !== 'created') throw new Error('expected a new organisation');
  return result;
}

const managerOf = (created: SignUpCreated) => ({
  tenant: {
    orgId: created.orgId,
    workspaceIds: [created.workspaceId],
    userId: created.userId,
    actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
  },
  role: 'owner' as const,
});

async function keyFor(created: SignUpCreated): Promise<AuthenticatedApiKey> {
  const { secret } = await createApiKey(managerOf(created), created.workspaceId, {
    name: 'Live test key',
    scopes: ['events:write', 'runs:read'],
  });
  const result = await authenticateApiKey(secret, clock);
  if (!result.ok) throw new Error('the new key did not authenticate');
  return result.key;
}

async function send(key: AuthenticatedApiKey, name: string) {
  const ctx = apiKeyRequestContext(key);
  const result = await publish(
    ctx.tenant,
    {
      workspaceId: key.workspaceId,
      name,
      data: {},
      source: ctx.source,
      principal: ctx.principal,
    },
    { clock },
  );
  return result.event;
}

describe('live stream services (T1.7)', () => {
  let pg: TestPostgres;
  let alpha: SignUpCreated;
  let beta: SignUpCreated;
  let alphaKey: AuthenticatedApiKey;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    alpha = await newOwner('Alpha Hotels');
    beta = await newOwner('Beta Resorts');
    alphaKey = await keyFor(alpha);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('reads the ledger after a cursor as IDs only, oldest first', async () => {
    const before = await liveHead(alpha.orgId, alpha.workspaceId);
    const first = await send(alphaKey, 'guest.message.received');
    const second = await send(alphaKey, 'guest.checkin.early_request');

    expect(await liveHead(alpha.orgId, alpha.workspaceId)).toBe(before + 2);
    const changes = await liveChangesAfter(alpha.orgId, alpha.workspaceId, before, 10);
    expect(changes).toEqual([
      {
        seq: before + 1,
        type: 'event.received',
        subject: { kind: 'event', id: first.id },
        correlationId: first.correlationId,
        ts: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      },
      expect.objectContaining({ seq: before + 2, subject: { kind: 'event', id: second.id } }),
    ]);
    expect(await liveChangesAfter(alpha.orgId, alpha.workspaceId, before, 1)).toHaveLength(1);
    expect(await liveChangesAfter(alpha.orgId, alpha.workspaceId, before + 2, 10)).toEqual([]);
  });

  it('never shows another tenant’s ledger, even with its workspace ID', async () => {
    await send(alphaKey, 'guest.message.received');
    // Beta's organisation with Alpha's workspace ID: RLS hides every row.
    expect(await liveHead(beta.orgId, alpha.workspaceId)).toBe(0);
    expect(await liveChangesAfter(beta.orgId, alpha.workspaceId, 0, 100)).toEqual([]);
    // Malformed IDs never reach SQL.
    await expect(liveHead('org_x', alpha.workspaceId)).rejects.toThrow();
  });

  it('lets a session stream only workspaces of organisations it is an active member of', async () => {
    const user = { id: alpha.userId, name: 'Morgan West' };
    const access = await resolveLiveWorkspace(user, alpha.workspaceId);
    expect(access).toMatchObject({
      org: { id: alpha.orgId },
      workspace: { id: alpha.workspaceId },
      member: { role: 'owner' },
    });
    expect(await resolveLiveWorkspace(user, beta.workspaceId)).toBeNull();
    expect(await resolveLiveWorkspace(user, newId('ws'))).toBeNull();
    expect(await resolveLiveWorkspace(user, 'ws_not-an-id')).toBeNull();
    expect(await resolveLiveWorkspace({ id: 'nobody', name: 'x' }, alpha.workspaceId)).toBeNull();
  });

  it('reports a revoked or expired key as no longer usable', async () => {
    const key = await keyFor(alpha);
    expect(await isApiKeyUsable(key, new Date())).toBe(true);
    if (key.expiresAt) {
      expect(await isApiKeyUsable(key, new Date(Date.parse(key.expiresAt) + 1))).toBe(false);
    }
    await revokeApiKey(managerOf(alpha), alpha.workspaceId, key.id);
    expect(await isApiKeyUsable(key, new Date())).toBe(false);
  });
});
