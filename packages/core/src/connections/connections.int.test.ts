// Connection service against the real migrations and roles (SPEC §10, SEC-01, SEC-03, SEC-10,
// D-17, D-106): credentials are sealed before storage and never returned; owners and admins
// create, every member lists; the ledger records the creation without secrets.

import { randomBytes } from 'node:crypto';
import {
  type ConnectionId,
  closeDatabase,
  configureDatabase,
  connections,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  connectionSecretPurpose,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { createVault, localKekProvider } from '@weir/vault';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { type ConnectionManager, createConnection, listConnections } from './manage';

const { ledgerEntries } = schema;
const vault = createVault(localKekProvider(Uint8Array.from(randomBytes(32))));
const hashPassword = async (password: string) => `test-hash:${password.length}`;

let counter = 0;
async function signUp(): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `conn-owner${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName: 'Northquay Group',
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function managerOf(created: SignUpCreated, role = 'owner'): ConnectionManager {
  return {
    tenant: {
      orgId: created.orgId,
      workspaceIds: [created.workspaceId],
      userId: created.userId,
      actor: { kind: 'user', id: created.userId, label: 'Morgan West' },
    },
    role,
  };
}

const tenantOf = (created: SignUpCreated): TenantCtx => managerOf(created).tenant;

describe('connection service', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp();
    bravo = await signUp();
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('seals the credentials, returns only names and writes the ledger', async () => {
    const created = await createConnection(
      managerOf(acme),
      acme.workspaceId,
      {
        name: 'Payments',
        baseUrl: 'https://api.payments.example/v1/',
        headers: { Authorization: 'Bearer sk_live_secret' },
      },
      { vault },
    );
    expect(created).toEqual({
      id: expect.stringMatching(/^conn_/),
      workspaceId: acme.workspaceId,
      kind: 'http',
      name: 'Payments',
      baseUrl: 'https://api.payments.example/v1',
      headerNames: ['Authorization'],
      createdAt: expect.any(String),
      createdBy: acme.userId,
    });
    expect(JSON.stringify(created)).not.toContain('sk_live_secret');

    const [row] = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select()
        .from(connections)
        .where(eq(connections.id, created.id as ConnectionId)),
    );
    expect(row?.configEnc).toMatch(/^cv1\./);
    expect(row?.configEnc).not.toContain('sk_live_secret');
    expect(
      JSON.parse(
        await vault.decrypt(
          { orgId: acme.orgId, purpose: connectionSecretPurpose(created.id) },
          row?.configEnc ?? '',
        ),
      ),
    ).toEqual({ headers: { Authorization: 'Bearer sk_live_secret' } });

    const entries = await withTenant(tenantOf(acme), (tx) =>
      tx
        .select({
          type: ledgerEntries.type,
          summary: ledgerEntries.summary,
          subject: ledgerEntries.subject,
          payload: ledgerEntries.payload,
        })
        .from(ledgerEntries)
        .where(eq(ledgerEntries.type, 'connection.created')),
    );
    expect(entries).toEqual([
      {
        type: 'connection.created',
        summary: 'Connection “Payments” created',
        subject: { kind: 'connection', id: created.id },
        payload: {
          name: 'Payments',
          kind: 'http',
          host: 'api.payments.example',
          headerNames: ['Authorization'],
        },
      },
    ]);
    expect(JSON.stringify(entries)).not.toContain('sk_live_secret');
    expect((await verify(tenantOf(acme), acme.workspaceId, { record: false })).ok).toBe(true);
  });

  it('lists connections to every member of the workspace only', async () => {
    await createConnection(
      managerOf(acme),
      acme.workspaceId,
      { name: 'SMS gateway', baseUrl: 'https://api.sms-gateway.example' },
      { vault },
    );
    const names = (await listConnections(tenantOf(acme), acme.workspaceId)).map((c) => c.name);
    expect(names).toEqual(['Payments', 'SMS gateway']);
    expect(await listConnections(tenantOf(bravo), bravo.workspaceId)).toEqual([]);
    await expect(listConnections(tenantOf(bravo), acme.workspaceId)).rejects.toBeInstanceOf(
      NotFound,
    );
  });

  it('refuses builders and other roles, other workspaces and invalid input', async () => {
    const input = { name: 'Payments', baseUrl: 'https://api.payments.example' };
    for (const role of ['builder', 'approver', 'viewer']) {
      await expect(
        createConnection(managerOf(acme, role), acme.workspaceId, input, { vault }),
      ).rejects.toBeInstanceOf(Forbidden);
    }
    await expect(
      createConnection(managerOf(acme, 'admin'), newId('ws'), input, { vault }),
    ).rejects.toBeInstanceOf(NotFound);
    const error = await createConnection(
      managerOf(acme, 'admin'),
      acme.workspaceId,
      {
        name: 'Payments',
        baseUrl: 'http://api.payments.example',
        headers: { 'X-Key': 'secret\r\nX-Evil: 1' },
      },
      { vault },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationFailed);
    expect((error as ValidationFailed).issues.map((i) => i.path)).toEqual([
      'baseUrl',
      'headers.X-Key',
    ]);
    expect(JSON.stringify(error)).not.toContain('secret');
  });
});
