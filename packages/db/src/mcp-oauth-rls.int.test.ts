// oauth_clients, oauth_grants and oauth_tokens (SPEC FR-111, SEC-01, SEC-04, D-263, D-264): tenant
// isolation, column grants, check constraints and the three pre-authentication lookup functions.
// Runs against the real infra/postgres image, roles and migrations.

import { createHash } from 'node:crypto';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import {
  newId,
  type OAuthClientId,
  type OAuthGrantId,
  type OAuthTokenId,
  type OrgId,
  type UserId,
  type WorkspaceId,
} from './ids';
import {
  findOAuthClient,
  findOAuthCodeByPrefix,
  findOAuthTokenByPrefix,
  insertOAuthClient,
  type NewOAuthClient,
} from './mcp-oauth-lookup';
import { runMigrations } from './migrate';
import { oauthClients, oauthGrants, oauthTokens, organisations, users, workspaces } from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'MCP OAuth tables test' };
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const LATER = '2030-01-01T00:00:00.000Z';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

function sqlState(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

async function failure(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return sqlState(error);
  }
  throw new Error('Expected the statement to fail.');
}

const INSUFFICIENT_PRIVILEGE = '42501';
const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';

interface Tenant {
  orgId: OrgId;
  workspaceIds: [WorkspaceId, WorkspaceId];
  userId: UserId;
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  return { orgId, workspaceIds, userId: newId('usr'), ctx: { orgId, workspaceIds, actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx.insert(users).values({ id: tenant.userId, name, email: `${tenant.userId}@x.test` });
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, id] of tenant.workspaceIds.entries()) {
      await tx.insert(workspaces).values({ id, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
    }
  });
}

let counter = 0;
/** A distinct valid prefix per call: the tag and 8 base32 characters. */
function nextPrefix(tag: 'wac_' | 'wat_' | 'wrt_'): string {
  counter += 1;
  return `${tag}${counter.toString(32).padStart(8, '0')}`;
}

const client = (patch: Partial<NewOAuthClient> = {}): NewOAuthClient => ({
  id: newId('ocl'),
  name: 'Claude',
  redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
  authMethod: 'none',
  secretHash: null,
  grantTypes: ['authorization_code', 'refresh_token'],
  ...patch,
});

function grantRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  clientId: OAuthClientId,
  patch: Partial<typeof oauthGrants.$inferInsert> = {},
): typeof oauthGrants.$inferInsert & { id: OAuthGrantId; codePrefix: string } {
  const codePrefix = patch.codePrefix ?? nextPrefix('wac_');
  return {
    id: newId('ogr'),
    orgId: tenant.orgId,
    workspaceId,
    clientId,
    userId: tenant.userId,
    scopes: ['contracts:call'],
    codePrefix,
    codeHash: hash(`${codePrefix}rest`),
    codeChallenge: CHALLENGE,
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    codeExpiresAt: LATER,
    ...patch,
  };
}

function tokenRow(
  tenant: Tenant,
  grant: { id: OAuthGrantId; workspaceId: WorkspaceId },
  kind: 'access' | 'refresh',
  patch: Partial<typeof oauthTokens.$inferInsert> = {},
): typeof oauthTokens.$inferInsert & { id: OAuthTokenId; prefix: string } {
  const prefix = patch.prefix ?? nextPrefix(kind === 'access' ? 'wat_' : 'wrt_');
  return {
    id: newId('otk'),
    orgId: tenant.orgId,
    workspaceId: grant.workspaceId,
    grantId: grant.id,
    kind,
    prefix,
    secretHash: hash(`${prefix}rest`),
    expiresAt: LATER,
    ...patch,
  };
}

describe('MCP OAuth tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  const claude = client();
  const confidential = client({
    name: 'Cursor',
    authMethod: 'client_secret_post',
    secretHash: hash('wcs_secret'),
  });
  let aGrant: ReturnType<typeof grantRow>;
  let a2Grant: ReturnType<typeof grantRow>;
  let bGrant: ReturnType<typeof grantRow>;
  let aAccess: ReturnType<typeof tokenRow>;
  let bRefresh: ReturnType<typeof tokenRow>;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    await insertOAuthClient(claude);
    await insertOAuthClient(confidential);
    aGrant = grantRow(a, a.workspaceIds[0], claude.id);
    a2Grant = grantRow(a, a.workspaceIds[1], claude.id);
    bGrant = grantRow(b, b.workspaceIds[0], claude.id);
    aAccess = tokenRow(a, aGrant, 'access');
    bRefresh = tokenRow(b, bGrant, 'refresh');
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(oauthGrants).values([aGrant, a2Grant]);
      await tx.insert(oauthTokens).values([aAccess, tokenRow(a, a2Grant, 'refresh')]);
    });
    await withTenant(b.ctx, async (tx) => {
      await tx.insert(oauthGrants).values(bGrant);
      await tx.insert(oauthTokens).values(bRefresh);
    });
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the grants and tokens of its own workspaces', async () => {
    const grantIds = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: oauthGrants.id }).from(oauthGrants))).map(
        (r) => r.id,
      );
    expect(await grantIds(b.ctx)).toEqual([bGrant.id]);
    expect(await grantIds(a1Only())).toEqual([aGrant.id]);
    expect((await grantIds(a.ctx)).sort()).toEqual([aGrant.id, a2Grant.id].sort());
    const tokenIds = async (ctx: TenantCtx) =>
      (await withTenant(ctx, (tx) => tx.select({ id: oauthTokens.id }).from(oauthTokens))).map(
        (r) => r.id,
      );
    expect(await tokenIds(b.ctx)).toEqual([bRefresh.id]);
    expect(await tokenIds(a1Only())).toEqual([aAccess.id]);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(oauthGrants).values(grantRow(a, a.workspaceIds[0], claude.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) => tx.insert(oauthTokens).values(tokenRow(a, aGrant, 'access'))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // A's token row pointing at B's grant: the grant is not visible, so the key does not match.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(oauthTokens)
            .values(tokenRow(a, { id: bGrant.id, workspaceId: a.workspaceIds[0] }, 'access')),
        ),
      ),
    ).toBeDefined();
    const revoked = await withTenant(b.ctx, (tx) =>
      tx
        .update(oauthGrants)
        .set({ status: 'revoked', revokedAt: LATER })
        .where(eq(oauthGrants.id, aGrant.id))
        .returning({ id: oauthGrants.id }),
    );
    expect(revoked).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx
        .delete(oauthTokens)
        .where(eq(oauthTokens.id, aAccess.id))
        .returning({ id: oauthTokens.id }),
    );
    expect(deleted).toEqual([]);
  });

  it('never lets the application read a hash or change what a grant or token is', async () => {
    for (const query of [
      sql`select secret_hash from oauth_clients`,
      sql`select code_hash from oauth_grants`,
      sql`select secret_hash from oauth_tokens`,
    ]) {
      expect(await failure(withTenant(a.ctx, (tx) => tx.execute(query)))).toBe(
        INSUFFICIENT_PRIVILEGE,
      );
    }
    for (const set of [
      { scopes: ['contracts:call'] },
      { userId: b.userId },
      { codeHash: hash('other') },
      { redirectUri: 'https://evil.example/cb' },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(oauthGrants).set(set).where(eq(oauthGrants.id, aGrant.id)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(oauthTokens).set({ expiresAt: LATER }).where(eq(oauthTokens.id, aAccess.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) => tx.delete(oauthGrants).where(eq(oauthGrants.id, aGrant.id))),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx.update(oauthClients).set({ name: 'Renamed' }).where(eq(oauthClients.id, claude.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // The lifecycle columns do change.
    const used = await withTenant(a.ctx, (tx) =>
      tx
        .update(oauthGrants)
        .set({ codeUsedAt: LATER, lastUsedAt: LATER })
        .where(eq(oauthGrants.id, aGrant.id))
        .returning({ id: oauthGrants.id }),
    );
    expect(used).toEqual([{ id: aGrant.id }]);
  });

  it('reads client names without a tenant, but never the secret hash', async () => {
    const rows = await withTenant(b.ctx, (tx) =>
      tx
        .select({ id: oauthClients.id, name: oauthClients.name })
        .from(oauthClients)
        .where(eq(oauthClients.id, claude.id)),
    );
    expect(rows).toEqual([{ id: claude.id, name: 'Claude' }]);
  });

  it('stores only hashes and well-formed values', async () => {
    const badClients: Partial<NewOAuthClient>[] = [
      { name: '' },
      { redirectUris: [] },
      { authMethod: 'private_key_jwt' },
      // A public client has no secret; a confidential one always has one.
      { authMethod: 'none', secretHash: hash('x') },
      { authMethod: 'client_secret_basic', secretHash: null },
      { authMethod: 'client_secret_basic', secretHash: 'wcs_plaintext' },
      { grantTypes: ['refresh_token'] },
      { grantTypes: ['authorization_code', 'client_credentials'] },
    ];
    for (const patch of badClients) {
      expect(await failure(insertOAuthClient(client(patch)))).toBe(CHECK_VIOLATION);
    }
    const badGrants: Partial<typeof oauthGrants.$inferInsert>[] = [
      { scopes: [] },
      // D-346: the nine API v1 scopes are allowed for the Weir CLI; anything else is not.
      { scopes: ['admin:everything'] },
      { cliOs: 'beos' },
      { cliVersion: 'x'.repeat(33) },
      { codePrefix: 'cdt_00000000' },
      { codeHash: 'plaintext' },
      { codeChallenge: 'short' },
      { status: 'revoked' },
      { status: 'deleted' as never },
    ];
    for (const patch of badGrants) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(oauthGrants).values(grantRow(a, a.workspaceIds[0], claude.id, patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const badTokens: [Partial<typeof oauthTokens.$inferInsert>, 'access' | 'refresh'][] = [
      [{ prefix: 'wrt_00000zzz' }, 'access'],
      [{ secretHash: 'wat_plaintext' }, 'access'],
      [{ status: 'rotated' }, 'access'],
      [{ kind: 'id_token' as never, prefix: 'wat_0000zzzz' }, 'access'],
    ];
    for (const [patch, kind] of badTokens) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(oauthTokens).values(tokenRow(a, aGrant, kind, patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    // Code and token prefixes are unique across Weir: they are looked up before the tenant.
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx
            .insert(oauthGrants)
            .values(grantRow(b, b.workspaceIds[0], claude.id, { codePrefix: aGrant.codePrefix })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(oauthTokens).values(tokenRow(b, bGrant, 'access', { prefix: aAccess.prefix })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
  });

  describe('lookup functions', () => {
    it('finds a client with its secret hash, and nothing for a malformed ID', async () => {
      expect(await findOAuthClient(confidential.id)).toEqual({
        ...confidential,
        secretHash: hash('wcs_secret'),
      });
      expect((await findOAuthClient(claude.id))?.secretHash).toBeNull();
      for (const id of ['', 'ocl_x', "ocl_' or 1=1 --", newId('ocl')]) {
        expect(await findOAuthClient(id), id).toBeNull();
      }
    });

    it('finds a code or a token by its prefix in any tenant, with the hash', async () => {
      const code = await findOAuthCodeByPrefix(bGrant.codePrefix);
      expect(code).toMatchObject({
        grantId: bGrant.id,
        orgId: b.orgId,
        workspaceId: b.workspaceIds[0],
        clientId: claude.id,
        userId: b.userId,
        scopes: ['contracts:call'],
        status: 'active',
        codeHash: bGrant.codeHash,
        codeChallenge: CHALLENGE,
        codeExpiresAt: LATER,
        codeUsedAt: null,
      });
      const token = await findOAuthTokenByPrefix(bRefresh.prefix);
      expect(token).toMatchObject({
        id: bRefresh.id,
        orgId: b.orgId,
        workspaceId: b.workspaceIds[0],
        grantId: bGrant.id,
        kind: 'refresh',
        secretHash: bRefresh.secretHash,
        status: 'active',
        grantStatus: 'active',
        clientId: claude.id,
        userId: b.userId,
      });
      for (const prefix of ['', 'wac_', 'cdt_00000000', 'wat_zzzzzzzz', "wat_' or 1=1"]) {
        expect(await findOAuthCodeByPrefix(prefix), prefix).toBeNull();
        expect(await findOAuthTokenByPrefix(prefix), prefix).toBeNull();
      }
    });

    it('leaves no setting behind that would widen what the owner role sees', async () => {
      await withTenant(a.ctx, async (tx) => {
        await tx.execute(sql`select * from oauth_token_lookup(${bRefresh.prefix})`);
        await tx.execute(sql`select * from oauth_code_lookup(${bGrant.codePrefix})`);
        const settings = await tx.execute(
          sql`select current_setting('app.oauth_token_prefix', true) as t,
                     current_setting('app.oauth_grant_id', true) as g,
                     current_setting('app.oauth_code_prefix', true) as c`,
        );
        expect(settings.rows[0]).toEqual({ t: '', g: '', c: '' });
        // weir_app cannot use the settings itself.
        await tx.execute(sql`select set_config('app.oauth_grant_id', ${bGrant.id}, true)`);
        const rows = await tx.select({ id: oauthGrants.id }).from(oauthGrants);
        expect(rows.map((r) => r.id)).not.toContain(bGrant.id);
      });
    });

    it('can be executed by weir_app only', async () => {
      for (const fn of [
        'oauth_client_lookup(text)',
        'oauth_code_lookup(text)',
        'oauth_token_lookup(text)',
      ]) {
        const rows = await withTenant(a.ctx, (tx) =>
          tx.execute(
            sql`select has_function_privilege('public', ${fn}, 'execute') as pub,
                       has_function_privilege('weir_app', ${fn}, 'execute') as app`,
          ),
        );
        expect(rows.rows[0], fn).toEqual({ pub: false, app: true });
      }
    });
  });
});
