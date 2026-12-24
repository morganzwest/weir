// API key service against the real migrations and roles (FR-110, SEC-01, SEC-04, SEC-10, D-86).

import {
  apiKeys,
  closeDatabase,
  configureDatabase,
  members,
  newId,
  runMigrations,
  schema,
  type TenantCtx,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { verify } from '@weir/ledger';
import {
  API_KEY_PATTERN,
  Conflict,
  Forbidden,
  NotFound,
  signUpSchema,
  ValidationFailed,
} from '@weir/schemas';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq } from 'drizzle-orm';

const { ledgerEntries } = schema;

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type SignUpCreated, signUpOwner } from '../identity/sign-up';
import { parseCreateKeyArgs, runCreateKeyScript } from './admin-script';
import { apiKeyRequestContext, authenticateApiKey, recordApiKeyUse } from './authenticate';
import { type ApiKeyManager, createApiKey, listApiKeys, revokeApiKey } from './manage';
import { generateApiKeySecret } from './secret';

const hashPassword = async (password: string) => `test-hash:${password.length}`;

let counter = 0;
async function signUp(organisationName = 'Northquay Group'): Promise<SignUpCreated> {
  counter += 1;
  const result = await signUpOwner(
    signUpSchema.parse({
      name: 'Morgan West',
      email: `owner${counter}@nqg.example`,
      password: 'correct horse battery staple',
      organisationName,
      terms: true,
    }),
    { hashPassword },
  );
  if (result.kind !== 'created') throw new Error('sign-up failed');
  return result;
}

function ownerOf(created: SignUpCreated, role = 'owner'): ApiKeyManager {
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

const tenantOf = (created: SignUpCreated): TenantCtx => ownerOf(created).tenant;

const now = new Date('2026-12-05T10:00:00.000Z');
const clock = { now: () => now };

async function ledgerTypes(created: SignUpCreated) {
  return withTenant(tenantOf(created), (tx) =>
    tx
      .select({
        type: ledgerEntries.type,
        summary: ledgerEntries.summary,
        subject: ledgerEntries.subject,
        actor: ledgerEntries.actor,
        payload: ledgerEntries.payload,
      })
      .from(ledgerEntries)
      .where(eq(ledgerEntries.workspaceId, created.workspaceId))
      .orderBy(ledgerEntries.seq),
  );
}

describe('API key service', () => {
  let pg: TestPostgres;
  let acme: SignUpCreated;
  let bravo: SignUpCreated;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    acme = await signUp('Acme Hotels');
    bravo = await signUp('Bravo Resorts');
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  describe('createApiKey', () => {
    it('returns the secret once, stores only its hash and prefix, and writes key.created', async () => {
      const { key, secret } = await createApiKey(
        ownerOf(acme),
        acme.workspaceId,
        { name: ' PMS webhook relay ', scopes: ['contracts:call', 'events:write'] },
        clock,
      );
      expect(secret).toMatch(API_KEY_PATTERN);
      expect(key).toMatchObject({
        workspaceId: acme.workspaceId,
        name: 'PMS webhook relay',
        prefix: secret.slice(0, 12),
        scopes: ['events:write', 'contracts:call'],
        contractNames: null,
        status: 'active',
        expiresAt: '2027-03-05T10:00:00.000Z',
        lastUsedAt: null,
        createdBy: acme.userId,
        revokedAt: null,
      });
      expect(JSON.stringify(key)).not.toContain(secret);

      const stored = await pg.psql(
        `select secret_hash = encode(sha256('${secret}'::bytea), 'hex') from api_keys where id = '${key.id}'`,
      );
      expect(stored.trim()).toBe('t');

      const entries = await ledgerTypes(acme);
      const created = entries.at(-1);
      expect(created).toMatchObject({
        type: 'key.created',
        summary: 'API key “PMS webhook relay” created with events:write, contracts:call',
        subject: { kind: 'key', id: key.id },
        actor: { kind: 'user', id: acme.userId },
        payload: {
          name: 'PMS webhook relay',
          prefix: key.prefix,
          scopes: ['events:write', 'contracts:call'],
          expiresAt: '2027-03-05T10:00:00.000Z',
        },
      });
      expect(JSON.stringify(entries)).not.toContain(secret);
      expect((await verify(tenantOf(acme), acme.workspaceId, { record: false })).ok).toBe(true);
    });

    it('creates keys that never expire', async () => {
      const { key } = await createApiKey(
        ownerOf(acme),
        acme.workspaceId,
        { name: 'Reporting export', scopes: ['ledger:read'], expiresInDays: null },
        clock,
      );
      expect(key.expiresAt).toBeNull();
    });

    it('lets admins create keys and refuses builders, approvers and viewers', async () => {
      await expect(
        createApiKey(ownerOf(acme, 'admin'), acme.workspaceId, {
          name: 'Admin key',
          scopes: ['events:write'],
        }),
      ).resolves.toHaveProperty('secret');
      for (const role of ['builder', 'approver', 'viewer', 'superuser']) {
        await expect(
          createApiKey(ownerOf(acme, role), acme.workspaceId, {
            name: 'Not allowed',
            scopes: ['events:write'],
          }),
          role,
        ).rejects.toBeInstanceOf(Forbidden);
      }
    });

    it('refuses a workspace outside the manager context', async () => {
      await expect(
        createApiKey(ownerOf(acme), bravo.workspaceId, {
          name: 'Sneaky',
          scopes: ['events:write'],
        }),
      ).rejects.toBeInstanceOf(NotFound);
    });

    it('reports invalid input as field issues with the prototype copy', async () => {
      const error = await createApiKey(ownerOf(acme), acme.workspaceId, {
        name: 'ab',
        scopes: [],
      }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationFailed);
      expect((error as ValidationFailed).issues).toEqual([
        { path: 'name', message: 'Name the key so you know where it is used.' },
        { path: 'scopes', message: 'Choose at least one scope.' },
      ]);
    });

    it('retries when a generated prefix is already taken', async () => {
      const taken = await createApiKey(ownerOf(bravo), bravo.workspaceId, {
        name: 'First',
        scopes: ['events:write'],
      });
      const fresh = generateApiKeySecret();
      // Random bytes that reproduce a given secret body: each byte is its character's index.
      const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
      const toBytes = (secret: string) =>
        Buffer.from([...secret.slice(4)].map((c) => alphabet.indexOf(c)));
      const sequences = [toBytes(taken.secret), toBytes(fresh)];
      let call = 0;
      const random = () => sequences[Math.min(call++, 1)] as Buffer;
      const { secret } = await createApiKey(
        ownerOf(acme),
        acme.workspaceId,
        { name: 'Second', scopes: ['events:write'] },
        { random },
      );
      expect(call).toBe(2);
      expect(secret).toBe(fresh);
    });
  });

  describe('listApiKeys', () => {
    it('lists only the workspace keys, newest first, without hashes', async () => {
      const list = await listApiKeys(ownerOf(bravo), bravo.workspaceId);
      expect(list.map((k) => k.name)).toEqual(['First']);
      expect(Object.keys(list[0] ?? {})).not.toContain('secretHash');
      const acmeList = await listApiKeys(ownerOf(acme), acme.workspaceId);
      expect(acmeList.length).toBeGreaterThanOrEqual(3);
      expect(acmeList.every((k) => k.workspaceId === acme.workspaceId)).toBe(true);
      await expect(listApiKeys(ownerOf(acme, 'viewer'), acme.workspaceId)).rejects.toBeInstanceOf(
        Forbidden,
      );
    });
  });

  describe('revokeApiKey', () => {
    it('revokes once, writes key.revoked, and refuses a second revoke', async () => {
      const { key } = await createApiKey(ownerOf(acme), acme.workspaceId, {
        name: 'Old staging key',
        scopes: ['events:write'],
      });
      const revoked = await revokeApiKey(ownerOf(acme), acme.workspaceId, key.id, clock);
      expect(revoked).toMatchObject({
        status: 'revoked',
        revokedAt: '2026-12-05T10:00:00.000Z',
        revokedBy: acme.userId,
      });
      expect((await ledgerTypes(acme)).at(-1)).toMatchObject({
        type: 'key.revoked',
        summary: 'API key “Old staging key” revoked',
        subject: { kind: 'key', id: key.id },
        payload: { name: 'Old staging key', prefix: key.prefix },
      });
      await expect(revokeApiKey(ownerOf(acme), acme.workspaceId, key.id)).rejects.toBeInstanceOf(
        Conflict,
      );
    });

    it('cannot reach another tenant key or a missing one', async () => {
      const [bravoKey] = await listApiKeys(ownerOf(bravo), bravo.workspaceId);
      await expect(
        revokeApiKey(ownerOf(acme), acme.workspaceId, bravoKey?.id ?? ''),
      ).rejects.toBeInstanceOf(NotFound);
      await expect(
        revokeApiKey(ownerOf(acme), acme.workspaceId, newId('key')),
      ).rejects.toBeInstanceOf(NotFound);
      await expect(
        revokeApiKey(ownerOf(acme, 'builder'), acme.workspaceId, newId('key')),
      ).rejects.toBeInstanceOf(Forbidden);
    });
  });

  describe('authenticateApiKey (D-86)', () => {
    it('accepts a valid key and scopes its request to the key workspace', async () => {
      const { key, secret } = await createApiKey(ownerOf(acme), acme.workspaceId, {
        name: 'Guest chat widget',
        scopes: ['events:write'],
      });
      const result = await authenticateApiKey(secret, clock);
      expect(result).toEqual({
        ok: true,
        key: {
          id: key.id,
          orgId: acme.orgId,
          workspaceId: acme.workspaceId,
          prefix: key.prefix,
          scopes: ['events:write'],
          expiresAt: key.expiresAt,
        },
      });
    });

    it('refuses unknown, malformed and tampered secrets alike', async () => {
      const { secret } = await createApiKey(ownerOf(acme), acme.workspaceId, {
        name: 'Tamper target',
        scopes: ['events:write'],
      });
      const tampered = `${secret.slice(0, -1)}${secret.endsWith('0') ? '1' : '0'}`;
      for (const candidate of [generateApiKeySecret(), 'cdt_short', '', tampered, `${secret} `]) {
        expect(await authenticateApiKey(candidate, clock), candidate).toEqual({
          ok: false,
          reason: 'invalid',
        });
      }
    });

    it('refuses revoked and expired keys', async () => {
      const revoked = await createApiKey(ownerOf(acme), acme.workspaceId, {
        name: 'Revoked',
        scopes: ['events:write'],
      });
      await revokeApiKey(ownerOf(acme), acme.workspaceId, revoked.key.id);
      expect(await authenticateApiKey(revoked.secret, clock)).toEqual({
        ok: false,
        reason: 'revoked',
      });

      const expiring = await createApiKey(
        ownerOf(acme),
        acme.workspaceId,
        { name: 'Short lived', scopes: ['events:write'], expiresInDays: 30 },
        clock,
      );
      const later = new Date(now.getTime() + 30 * 86_400_000);
      expect(await authenticateApiKey(expiring.secret, { now: () => later })).toEqual({
        ok: false,
        reason: 'expired',
      });
      const before = new Date(later.getTime() - 1);
      expect((await authenticateApiKey(expiring.secret, { now: () => before })).ok).toBe(true);
    });

    it('records last use at most once a minute', async () => {
      const { secret } = await createApiKey(ownerOf(acme), acme.workspaceId, {
        name: 'Usage',
        scopes: ['events:write'],
      });
      const result = await authenticateApiKey(secret, clock);
      if (!result.ok) throw new Error('expected ok');
      expect(await recordApiKeyUse(result.key, now)).toBe(true);
      expect(await recordApiKeyUse(result.key, new Date(now.getTime() + 59_000))).toBe(false);
      expect(await recordApiKeyUse(result.key, new Date(now.getTime() + 61_000))).toBe(true);
      const [row] = await withTenant(apiKeyRequestContext(result.key).tenant, (tx) =>
        tx
          .select({ lastUsedAt: apiKeys.lastUsedAt })
          .from(apiKeys)
          .where(eq(apiKeys.id, result.key.id)),
      );
      expect(row?.lastUsedAt).toBe('2026-12-05T10:01:01.000Z');
    });

    it('gives a request context that sees only the key workspace', async () => {
      const { secret } = await createApiKey(ownerOf(bravo), bravo.workspaceId, {
        name: 'Bravo key',
        scopes: ['events:write'],
      });
      const result = await authenticateApiKey(secret, clock);
      if (!result.ok) throw new Error('expected ok');
      const seen = await withTenant(apiKeyRequestContext(result.key).tenant, (tx) =>
        tx.select({ ws: apiKeys.workspaceId }).from(apiKeys),
      );
      expect(new Set(seen.map((r) => r.ws))).toEqual(new Set([bravo.workspaceId]));
    });
  });

  describe('admin script (D-86)', () => {
    async function emailOf(created: SignUpCreated): Promise<string> {
      const [user] = await withTenant(tenantOf(created), (tx) =>
        tx
          .select({ email: schema.users.email })
          .from(schema.users)
          .where(eq(schema.users.id, created.userId)),
      );
      return user?.email ?? '';
    }

    function args(argv: string[]) {
      const parsed = parseCreateKeyArgs(argv);
      if (!parsed.ok) throw new Error(parsed.message);
      return parsed.args;
    }

    it('creates a key in the primary workspace as the owner', async () => {
      const email = await emailOf(acme);
      const result = await runCreateKeyScript(
        args(['--', '--email', email.toUpperCase(), '--name', 'Demo key']),
        clock,
      );
      expect(result.orgSlug).toMatch(/^acme-hotels/);
      expect(result.workspaceName).toBe('Production');
      expect(result.key).toMatchObject({
        workspaceId: acme.workspaceId,
        name: 'Demo key',
        scopes: ['events:write'],
        createdBy: acme.userId,
      });
      expect((await authenticateApiKey(result.secret, clock)).ok).toBe(true);
    });

    it('refuses unknown users, non-members and members without the right role', async () => {
      await expect(
        runCreateKeyScript(args(['--email', 'nobody@nqg.example', '--name', 'Demo key'])),
      ).rejects.toThrow('No user has that email address.');
      const email = await emailOf(acme);
      await expect(
        runCreateKeyScript(args(['--email', email, '--org', 'bravo', '--name', 'Demo key'])),
      ).rejects.toThrow('not an active member of that organisation');
      await expect(
        runCreateKeyScript(args(['--email', email, '--workspace', 'Staging', '--name', 'Demo'])),
      ).rejects.toThrow('No workspace of that organisation matches --workspace.');

      await withTenant(tenantOf(acme), (tx) =>
        tx.update(members).set({ role: 'builder' }).where(eq(members.userId, acme.userId)),
      );
      try {
        await expect(
          runCreateKeyScript(args(['--email', email, '--name', 'Demo key'])),
        ).rejects.toBeInstanceOf(Forbidden);
      } finally {
        await withTenant(tenantOf(acme), (tx) =>
          tx.update(members).set({ role: 'owner' }).where(eq(members.userId, acme.userId)),
        );
      }
    });

    it('selects a workspace by ID', async () => {
      const email = await emailOf(bravo);
      const result = await runCreateKeyScript(
        args([
          '--email',
          email,
          '--workspace',
          bravo.workspaceId as WorkspaceId,
          '--name',
          'Bravo',
        ]),
      );
      expect(result.key.workspaceId).toBe(bravo.workspaceId);
    });
  });
});
