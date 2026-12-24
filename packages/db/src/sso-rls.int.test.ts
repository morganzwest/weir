// sso_connections and sso_domains (FR-12, D-03, D-158): tenant isolation, one organisation per
// verified domain, check constraints and the pre-authentication discovery function. Runs against
// the real infra/postgres image, roles and migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { newId, type OrgId } from './ids';
import { runMigrations } from './migrate';
import { organisations, ssoConnections, ssoDomains } from './schema';
import { discoverSsoDomain, emailDomain } from './sso-lookup';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'SSO table test' };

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

const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const RLS_VIOLATION = '42501';

const CERT = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
const MAP = { email: 'email', firstName: '', lastName: '', displayName: '' };

function tenant(): { orgId: OrgId; ctx: TenantCtx } {
  const orgId = newId('org');
  return { orgId, ctx: { orgId, workspaceIds: [], actor } };
}

async function seedOrg(t: { orgId: OrgId; ctx: TenantCtx }, enforced = false) {
  await withTenant(t.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: t.orgId, name: 'Org', slug: `o-${t.orgId.slice(-10)}`, ssoEnforced: enforced });
    await tx.insert(ssoConnections).values({
      orgId: t.orgId,
      enabled: true,
      idpEntityId: 'https://idp.example/entity',
      idpSsoUrl: 'https://idp.example/sso',
      idpCertificates: [CERT],
      attributeMap: MAP,
    });
  });
}

describe('sso tables', () => {
  let pg: TestPostgres;
  const a = tenant();
  const b = tenant();

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seedOrg(a, true);
    await seedOrg(b);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('keeps each organisation to its own connection and domains', async () => {
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(ssoDomains)
        .values({ orgId: a.orgId, domain: 'acme.test', verificationToken: 't1' }),
    );
    const seenByB = await withTenant(b.ctx, async (tx) => ({
      connections: await tx.select().from(ssoConnections),
      domains: await tx.select().from(ssoDomains),
    }));
    expect(seenByB.connections.map((c) => c.orgId)).toEqual([b.orgId]);
    expect(seenByB.domains).toEqual([]);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx
            .insert(ssoDomains)
            .values({ orgId: a.orgId, domain: 'evil.test', verificationToken: 'x' }),
        ),
      ),
    ).toBe(RLS_VIOLATION);
    const updated = await withTenant(b.ctx, (tx) =>
      tx
        .update(ssoConnections)
        .set({ enabled: false })
        .where(eq(ssoConnections.orgId, a.orgId))
        .returning(),
    );
    expect(updated).toEqual([]);
  });

  it('lets a verified domain belong to one organisation only', async () => {
    await withTenant(b.ctx, (tx) =>
      tx
        .insert(ssoDomains)
        .values({ orgId: b.orgId, domain: 'acme.test', verificationToken: 't2' }),
    );
    await withTenant(a.ctx, (tx) =>
      tx
        .update(ssoDomains)
        .set({ verifiedAt: new Date().toISOString() })
        .where(eq(ssoDomains.domain, 'acme.test')),
    );
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx
            .update(ssoDomains)
            .set({ verifiedAt: new Date().toISOString() })
            .where(eq(ssoDomains.domain, 'acme.test')),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
  });

  it('rejects bad domains, admin JIT roles and missing certificates', async () => {
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(ssoDomains)
            .values({ orgId: a.orgId, domain: 'Not A Domain', verificationToken: 'x' }),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(ssoConnections)
            .set({ jitDefaultRole: 'admin' })
            .where(eq(ssoConnections.orgId, a.orgId)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(ssoConnections)
            .set({ idpCertificates: [] })
            .where(eq(ssoConnections.orgId, a.orgId)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('discovers only verified domains of enabled connections, and leaves no tenant setting behind', async () => {
    expect(await discoverSsoDomain('ACME.test.')).toEqual({
      orgId: a.orgId,
      enforced: true,
      breakGlassUserId: null,
    });
    expect(await discoverSsoDomain('unknown.test')).toBeNull();
    expect(await discoverSsoDomain("x' or 1=1 --")).toBeNull();

    // Inside another tenant's transaction the function restores app.org_id afterwards.
    const after = await withTenant(b.ctx, async (tx) => {
      await tx.execute(sql`select * from sso_discover('acme.test')`);
      const rows = await tx.execute<{ org: string }>(
        sql`select current_setting('app.org_id', true) as org`,
      );
      return rows.rows[0]?.org;
    });
    expect(after).toBe(b.orgId);

    await withTenant(a.ctx, (tx) =>
      tx.update(ssoConnections).set({ enabled: false }).where(eq(ssoConnections.orgId, a.orgId)),
    );
    expect(await discoverSsoDomain('acme.test')).toBeNull();
  });

  it('cannot read other tenants through the owner-only discovery policy', async () => {
    const rows = await withTenant(b.ctx, async (tx) => {
      await tx.execute(sql`select set_config('app.sso_domain', 'acme.test', true)`);
      return tx.select().from(ssoDomains).where(eq(ssoDomains.orgId, a.orgId));
    });
    expect(rows).toEqual([]);
  });

  it('derives the domain of an email address', () => {
    expect(emailDomain('Ada@Acme.Test')).toBe('acme.test');
    expect(emailDomain('no-at-sign')).toBeNull();
    expect(emailDomain('trailing@')).toBeNull();
  });
});
