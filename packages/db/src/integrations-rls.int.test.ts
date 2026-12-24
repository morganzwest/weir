// hubspot_connections and notification_targets (D-218, D-219, SEC-01, SEC-03): tenant isolation,
// grants, check constraints and hubspot_poll_targets(). D-242 adds OAuth credentials and their
// renewal lock; D-243 adds hubspot_actions. Runs against the real infra/postgres image, roles and
// migrations.

import { startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, configureDatabase } from './client';
import { hubspotAppConnections } from './hubspot-app-connections';
import { hubspotCredentialStore, type SealingVault } from './hubspot-credentials';
import { hubspotPollTargets } from './hubspot-poll-targets';
import { hubspotWebhookTenant } from './hubspot-webhook-tenant';
import {
  type HubspotConnectionId,
  type MessageId,
  type NotificationTargetId,
  newId,
  type OrgId,
  type WorkspaceId,
} from './ids';
import { runMigrations } from './migrate';
import {
  conversationMessages,
  hubspotActions,
  hubspotConnections,
  notificationTargets,
  organisations,
  workspaces,
} from './schema';
import { type TenantCtx, withTenant } from './tenant';

const actor = { kind: 'system', id: 'test', label: 'Integrations test' };
const SEALED = 'cv1.eyJwIjoibG9jYWwtZmlsZSJ9';
const NOW = '2026-12-08T10:00:00.000Z';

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
  ctx: TenantCtx;
}

function makeTenant(): Tenant {
  const orgId = newId('org');
  const workspaceIds: [WorkspaceId, WorkspaceId] = [newId('ws'), newId('ws')];
  return { orgId, workspaceIds, ctx: { orgId, workspaceIds, actor } };
}

async function seed(tenant: Tenant, name: string): Promise<void> {
  await withTenant(tenant.ctx, async (tx) => {
    await tx
      .insert(organisations)
      .values({ id: tenant.orgId, name, slug: `${name}-${tenant.orgId}` });
    for (const [i, workspaceId] of tenant.workspaceIds.entries()) {
      await tx
        .insert(workspaces)
        .values({ id: workspaceId, orgId: tenant.orgId, name: `Workspace ${i + 1}` });
    }
  });
}

let portal = 1000;

function hubspotRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof hubspotConnections.$inferInsert> = {},
): typeof hubspotConnections.$inferInsert & { id: HubspotConnectionId } {
  portal += 1;
  return {
    id: newId('hsc'),
    orgId: tenant.orgId,
    workspaceId,
    name: 'HubSpot',
    portalId: String(portal),
    uiDomain: 'app-eu1.hubspot.com',
    tokenEnc: SEALED,
    replyAsActor: 'A-123',
    replyAsName: 'Guest team',
    messagesAfter: NOW,
    ticketsAfter: NOW,
    ...patch,
  };
}

function targetRow(
  tenant: Tenant,
  workspaceId: WorkspaceId,
  patch: Partial<typeof notificationTargets.$inferInsert> = {},
): typeof notificationTargets.$inferInsert & { id: NotificationTargetId } {
  return {
    id: newId('ntt'),
    orgId: tenant.orgId,
    workspaceId,
    kind: 'teams',
    name: 'Approvals channel',
    urlEnc: SEALED,
    urlHost: 'prod-01.westeurope.logic.azure.com',
    kinds: ['approval_needed', 'approval_decided'],
    ...patch,
  };
}

describe('integration tables', () => {
  let pg: TestPostgres;
  const a = makeTenant();
  const b = makeTenant();
  const a1Only = (): TenantCtx => ({ ...a.ctx, workspaceIds: [a.workspaceIds[0]] });
  let aHub: HubspotConnectionId;
  let a2Hub: HubspotConnectionId;
  let bHub: HubspotConnectionId;
  let aTarget: NotificationTargetId;
  let bTarget: NotificationTargetId;

  beforeAll(async () => {
    pg = await startPostgres({ migrate: runMigrations });
    await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
    await seed(a, 'acme');
    await seed(b, 'bravo');
    const insert = async (tenant: Tenant, workspaceId: WorkspaceId) => {
      const hub = hubspotRow(tenant, workspaceId);
      const target = targetRow(tenant, workspaceId);
      await withTenant(tenant.ctx, async (tx) => {
        await tx.insert(hubspotConnections).values(hub);
        await tx.insert(notificationTargets).values(target);
      });
      return [hub.id, target.id] as const;
    };
    [aHub, aTarget] = await insert(a, a.workspaceIds[0]);
    [a2Hub] = await insert(a, a.workspaceIds[1]);
    [bHub, bTarget] = await insert(b, b.workspaceIds[0]);
  });

  afterAll(async () => {
    await closeDatabase();
    await pg?.stop();
  });

  it('shows a tenant only the connections and targets of its own workspaces', async () => {
    const hubIds = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ id: hubspotConnections.id }).from(hubspotConnections),
        )
      ).map((r) => r.id);
    expect(await hubIds(b.ctx)).toEqual([bHub]);
    expect(await hubIds(a1Only())).toEqual([aHub]);
    expect((await hubIds(a.ctx)).sort()).toEqual([aHub, a2Hub].sort());
    const targetIds = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ id: notificationTargets.id }).from(notificationTargets),
        )
      ).map((r) => r.id);
    expect(await targetIds(b.ctx)).toEqual([bTarget]);
    expect(await targetIds(a1Only())).toEqual([aTarget]);
  });

  it('refuses rows in another tenant and cannot change or delete them', async () => {
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(hubspotConnections).values(hubspotRow(a, a.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(notificationTargets).values(targetRow(a, a.workspaceIds[0])),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const paused = await withTenant(b.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({ status: 'paused' })
        .where(eq(hubspotConnections.id, aHub))
        .returning(),
    );
    expect(paused).toEqual([]);
    const deleted = await withTenant(b.ctx, (tx) =>
      tx.delete(notificationTargets).where(eq(notificationTargets.id, aTarget)).returning(),
    );
    expect(deleted).toEqual([]);
  });

  it('lets the application change settings and cursors but never the account or tenant', async () => {
    const updated = await withTenant(a.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({ name: 'Guest help desk', tokenEnc: `${SEALED}x`, messagesAfter: NOW })
        .where(eq(hubspotConnections.id, aHub))
        .returning({ name: hubspotConnections.name }),
    );
    expect(updated).toEqual([{ name: 'Guest help desk' }]);
    for (const set of [{ portalId: '999' }, { workspaceId: a.workspaceIds[1] }]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.update(hubspotConnections).set(set).where(eq(hubspotConnections.id, aHub)),
          ),
        ),
      ).toBe(INSUFFICIENT_PRIVILEGE);
    }
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(notificationTargets)
            .set({ kind: 'teams' })
            .where(eq(notificationTargets.id, aTarget)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
  });

  it('connects one HubSpot account once per workspace', async () => {
    const [existing] = await withTenant(a.ctx, (tx) =>
      tx
        .select({ portalId: hubspotConnections.portalId })
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, aHub)),
    );
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(hubspotConnections)
            .values(hubspotRow(a, a.workspaceIds[0], { portalId: existing?.portalId ?? '' })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    // The same account in another workspace is another connection.
    await withTenant(a.ctx, (tx) =>
      tx
        .insert(hubspotConnections)
        .values(hubspotRow(a, a.workspaceIds[1], { portalId: existing?.portalId ?? '' })),
    );
  });

  it('stores only sealed secrets and well-formed settings', async () => {
    const badHub: Partial<typeof hubspotConnections.$inferInsert>[] = [
      { tokenEnc: 'pat-eu1-plaintext' },
      { portalId: 'abc' },
      { replyAsActor: 'V-1' },
      { replyAsName: '' },
      { status: 'deleted' as never },
      { name: 'ab' },
      { uiDomain: 'https://app.hubspot.com' },
      { inboxIds: Array.from({ length: 51 }, (_, i) => String(i)) },
      { lastError: 'x'.repeat(301) },
      // D-237, D-238.
      { channelAccounts: {} },
      { channelAccounts: Array.from({ length: 201 }, () => ({})) },
      { webhooks: true },
      { webhooks: true, webhookSecretEnc: 'plain-client-secret' },
    ];
    for (const patch of badHub) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(hubspotConnections).values(hubspotRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const badTarget: Partial<typeof notificationTargets.$inferInsert>[] = [
      { urlEnc: 'https://prod-01.westeurope.logic.azure.com/workflows/x' },
      { kind: 'slack' as never },
      { kinds: [] },
      { kinds: ['member_joined'] },
      { urlHost: 'https://x' },
      { status: 'failed' as never },
    ];
    for (const patch of badTarget) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(notificationTargets).values(targetRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
  });

  it('records HubSpot message IDs on sent replies and nothing else', async () => {
    const msg: typeof conversationMessages.$inferInsert & { id: MessageId } = {
      id: newId('msg'),
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      conversationId: 'hubspot-1001-77',
      channel: 'hubspot',
      direction: 'outbound',
      body: 'Your room is ready.',
      sentAt: NOW,
    };
    await withTenant(a.ctx, (tx) => tx.insert(conversationMessages).values(msg));
    const recorded = await withTenant(a.ctx, (tx) =>
      tx
        .update(conversationMessages)
        .set({ externalId: 'hs-msg-1' })
        .where(eq(conversationMessages.id, msg.id))
        .returning({ externalId: conversationMessages.externalId }),
    );
    expect(recorded).toEqual([{ externalId: 'hs-msg-1' }]);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(conversationMessages)
            .set({ body: 'Changed' })
            .where(eq(conversationMessages.id, msg.id)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(conversationMessages)
            .set({ externalId: 'x'.repeat(201) })
            .where(eq(conversationMessages.id, msg.id)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
  });

  it('keeps channel accounts and the sealed webhook secret, and finds a webhook tenant (D-238)', async () => {
    const accounts = [
      {
        id: '55',
        channelId: '1002',
        kind: 'email',
        name: 'Front desk',
        inboxId: '10',
        active: true,
      },
    ];
    const [changed] = await withTenant(a.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({
          channelAccounts: accounts,
          channelsReadAt: NOW,
          webhooks: true,
          webhookSecretEnc: SEALED,
          lastWebhookAt: NOW,
        })
        .where(eq(hubspotConnections.id, aHub))
        .returning({ accounts: hubspotConnections.channelAccounts }),
    );
    expect(changed?.accounts).toEqual(accounts);
    expect(await hubspotWebhookTenant(aHub)).toEqual({
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      connectionId: aHub,
    });
    // Webhooks off, unknown and malformed IDs give nothing.
    expect(await hubspotWebhookTenant(a2Hub)).toBeNull();
    expect(await hubspotWebhookTenant(newId('hsc'))).toBeNull();
    expect(await hubspotWebhookTenant("hsc_x' or true --")).toBeNull();
    // Turning webhooks on without a secret is refused.
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(hubspotConnections)
            .set({ webhookSecretEnc: null })
            .where(eq(hubspotConnections.id, aHub)),
        ),
      ),
    ).toBe(CHECK_VIOLATION);
    // The function's flag does not leak.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: hubspotConnections.id }).from(hubspotConnections),
    );
    expect(seen.map((r) => r.id)).toEqual([bHub]);
  });

  it('lists the active connections of every tenant for the poller, as IDs only', async () => {
    await withTenant(b.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({ status: 'paused' })
        .where(eq(hubspotConnections.id, bHub)),
    );
    const targets = await hubspotPollTargets();
    const ids = targets.map((t) => t.connectionId);
    expect(ids).toContain(aHub);
    expect(ids).toContain(a2Hub);
    expect(ids).not.toContain(bHub);
    expect(targets.find((t) => t.connectionId === aHub)).toEqual({
      orgId: a.orgId,
      workspaceId: a.workspaceIds[0],
      connectionId: aHub,
    });
    // The function's flag does not leak: afterwards a tenant still sees only its own rows.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: hubspotConnections.id }).from(hubspotConnections),
    );
    expect(seen.map((r) => r.id)).toEqual([bHub]);
  });

  it('keeps CRM actions of a connection to its tenant (D-243)', async () => {
    const action = (tenant: Tenant, workspaceId: WorkspaceId, connectionId: HubspotConnectionId) =>
      ({
        connectionId,
        action: 'create_contact',
        orgId: tenant.orgId,
        workspaceId,
      }) as const;
    await withTenant(a.ctx, (tx) =>
      tx.insert(hubspotActions).values(action(a, a.workspaceIds[0], aHub)),
    );
    await withTenant(b.ctx, (tx) =>
      tx.insert(hubspotActions).values(action(b, b.workspaceIds[0], bHub)),
    );
    const seen = async (ctx: TenantCtx) =>
      (
        await withTenant(ctx, (tx) =>
          tx.select({ id: hubspotActions.connectionId }).from(hubspotActions),
        )
      ).map((r) => r.id);
    expect(await seen(b.ctx)).toEqual([bHub]);
    expect(await seen(a.ctx)).toEqual([aHub]);
    // Not into another tenant, nor against another tenant's connection.
    expect(
      await failure(
        withTenant(b.ctx, (tx) =>
          tx.insert(hubspotActions).values(action(a, a.workspaceIds[0], aHub)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    const changed = await withTenant(b.ctx, (tx) =>
      tx
        .update(hubspotActions)
        .set({ requireApproval: true })
        .where(eq(hubspotActions.connectionId, aHub))
        .returning(),
    );
    expect(changed).toEqual([]);
    // Settings change; identity does not.
    const [updated] = await withTenant(a.ctx, (tx) =>
      tx
        .update(hubspotActions)
        .set({ requireApproval: true, riskOverride: 'high' })
        .where(eq(hubspotActions.connectionId, aHub))
        .returning({ requireApproval: hubspotActions.requireApproval }),
    );
    expect(updated).toEqual({ requireApproval: true });
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .update(hubspotActions)
            .set({ action: 'update_contact' })
            .where(eq(hubspotActions.connectionId, aHub)),
        ),
      ),
    ).toBe(INSUFFICIENT_PRIVILEGE);
    // On needs a contract; only the built-in actions and tiers.
    for (const patch of [
      { action: 'update_ticket' as const, enabled: true },
      { action: 'delete_contact' as never },
      { action: 'add_note' as const, riskOverride: 'extreme' as never },
    ]) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(hubspotActions).values({ ...action(a, a.workspaceIds[0], aHub), ...patch }),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    // Actions go with their connection.
    const doomed = hubspotRow(a, a.workspaceIds[0]);
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(hubspotConnections).values(doomed);
      await tx.insert(hubspotActions).values(action(a, a.workspaceIds[0], doomed.id));
      await tx.delete(hubspotConnections).where(eq(hubspotConnections.id, doomed.id));
    });
    const left = await withTenant(a.ctx, (tx) =>
      tx.select().from(hubspotActions).where(eq(hubspotActions.connectionId, doomed.id)),
    );
    expect(left).toEqual([]);
  });

  it('stores OAuth credentials sealed and well formed, and one prefix per workspace (D-242)', async () => {
    const bad: Partial<typeof hubspotConnections.$inferInsert>[] = [
      { authKind: 'oauth' },
      { authKind: 'oauth', refreshTokenEnc: SEALED },
      { authKind: 'oauth', refreshTokenEnc: 'refresh-plain', tokenExpiresAt: NOW },
      { refreshTokenEnc: SEALED, tokenExpiresAt: NOW },
      { authKind: 'saml' as never },
      { scopes: ['tickets; drop'] },
      { actionPrefix: 'HubSpot' },
    ];
    for (const patch of bad) {
      expect(
        await failure(
          withTenant(a.ctx, (tx) =>
            tx.insert(hubspotConnections).values(hubspotRow(a, a.workspaceIds[0], patch)),
          ),
        ),
      ).toBe(CHECK_VIOLATION);
    }
    const oauth = hubspotRow(a, a.workspaceIds[1], {
      authKind: 'oauth',
      refreshTokenEnc: SEALED,
      tokenExpiresAt: NOW,
      scopes: ['oauth', 'tickets', 'crm.objects.contacts.write'],
      actionPrefix: 'hubspot',
    });
    await withTenant(a.ctx, (tx) => tx.insert(hubspotConnections).values(oauth));
    expect(
      await failure(
        withTenant(a.ctx, (tx) =>
          tx
            .insert(hubspotConnections)
            .values(hubspotRow(a, a.workspaceIds[1], { actionPrefix: 'hubspot' })),
        ),
      ),
    ).toBe(UNIQUE_VIOLATION);
    // The application may switch a connection's sign-in and set its prefix.
    const [switched] = await withTenant(a.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({ authKind: 'private_app', refreshTokenEnc: null, tokenExpiresAt: null, scopes: [] })
        .where(eq(hubspotConnections.id, oauth.id))
        .returning({ authKind: hubspotConnections.authKind }),
    );
    expect(switched).toEqual({ authKind: 'private_app' });
  });

  it('finds the OAuth connections of a HubSpot account for the app, as IDs only (D-313)', async () => {
    const shared = '7700001';
    const oauth = { authKind: 'oauth', refreshTokenEnc: SEALED, tokenExpiresAt: NOW } as const;
    const aOauth = hubspotRow(a, a.workspaceIds[0], { ...oauth, portalId: shared });
    const bOauth = hubspotRow(b, b.workspaceIds[1], { ...oauth, portalId: shared });
    const aPrivate = hubspotRow(a, a.workspaceIds[1], { portalId: shared });
    await withTenant(a.ctx, async (tx) => {
      await tx.insert(hubspotConnections).values(aOauth);
      await tx.insert(hubspotConnections).values(aPrivate);
    });
    await withTenant(b.ctx, (tx) => tx.insert(hubspotConnections).values(bOauth));

    // Both tenants' OAuth connections of the portal; never a private app connection.
    const found = await hubspotAppConnections(shared);
    expect(found).toEqual([
      { orgId: a.orgId, workspaceId: a.workspaceIds[0], connectionId: aOauth.id },
      { orgId: b.orgId, workspaceId: b.workspaceIds[1], connectionId: bOauth.id },
    ]);
    expect(await hubspotAppConnections('7700002')).toEqual([]);
    expect(await hubspotAppConnections("1' or true --")).toEqual([]);
    expect(await hubspotAppConnections('')).toEqual([]);

    // The switch and the last call are the application's to change, in its own tenant only.
    const [changed] = await withTenant(a.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({ workflowActions: false, lastWorkflowActionAt: NOW })
        .where(eq(hubspotConnections.id, aOauth.id))
        .returning({ on: hubspotConnections.workflowActions }),
    );
    expect(changed).toEqual({ on: false });
    const crossed = await withTenant(a.ctx, (tx) =>
      tx
        .update(hubspotConnections)
        .set({ workflowActions: false })
        .where(eq(hubspotConnections.id, bOauth.id))
        .returning({ id: hubspotConnections.id }),
    );
    expect(crossed).toEqual([]);
    // New connections allow workflow actions by default.
    const [bRow] = await withTenant(b.ctx, (tx) =>
      tx
        .select({ on: hubspotConnections.workflowActions })
        .from(hubspotConnections)
        .where(eq(hubspotConnections.id, bOauth.id)),
    );
    expect(bRow).toEqual({ on: true });

    // The function's flag does not leak: afterwards a tenant still sees only its own rows.
    const seen = await withTenant(b.ctx, (tx) =>
      tx.select({ id: hubspotConnections.id }).from(hubspotConnections),
    );
    expect(seen.map((r) => r.id).sort()).toEqual([bHub, bOauth.id].sort());
    // weir_app cannot call it with a crafted flag to read other tenants either.
    const leaked = await withTenant(b.ctx, async (tx) => {
      await tx.execute(sql`select set_config('app.hubspot_poll', 'on', true)`);
      return tx.select({ id: hubspotConnections.id }).from(hubspotConnections);
    });
    expect(leaked.map((r) => r.id)).not.toContain(aOauth.id);
  });

  it('opens and renews OAuth credentials once at a time (D-242)', async () => {
    // A stand-in vault: sealed values carry their purpose, so a wrong purpose fails to open.
    const fakeVault: SealingVault = {
      async encrypt({ purpose }, plaintext) {
        return `cv1.${Buffer.from(JSON.stringify([purpose, plaintext])).toString('base64url')}`;
      },
      async decrypt({ purpose }, sealed) {
        const [p, plain] = JSON.parse(
          Buffer.from(sealed.slice(4), 'base64url').toString('utf8'),
        ) as [string, string];
        if (p !== purpose) throw new Error('wrong purpose');
        return plain;
      },
    };
    const id = newId('hsc');
    const ref = { orgId: a.orgId, workspaceId: a.workspaceIds[0], connectionId: id };
    await withTenant(a.ctx, async (tx) =>
      tx.insert(hubspotConnections).values(
        hubspotRow(a, a.workspaceIds[0], {
          id,
          authKind: 'oauth',
          tokenEnc: await fakeVault.encrypt(
            { orgId: a.orgId, purpose: `hubspot-connection:${id}` },
            'access-1',
          ),
          refreshTokenEnc: await fakeVault.encrypt(
            { orgId: a.orgId, purpose: `hubspot-refresh:${id}` },
            'refresh-1',
          ),
          tokenExpiresAt: NOW,
        }),
      ),
    );
    const store = hubspotCredentialStore(fakeVault);
    expect(await store.load(ref)).toEqual({
      kind: 'oauth',
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.parse(NOW),
    });
    // Two renewals at once: the second waits for the lock and sees the first one's token.
    let renewals = 0;
    const renew = () =>
      store.renew(ref, async (current) => {
        if (current.accessToken !== 'access-1') return null;
        renewals += 1;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return {
          accessToken: 'access-2',
          refreshToken: 'refresh-2',
          expiresAt: Date.parse(NOW) + 1_800_000,
        };
      });
    const [first, second] = await Promise.all([renew(), renew()]);
    expect(renewals).toBe(1);
    expect(first).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
    expect(second).toMatchObject({ accessToken: 'access-2', refreshToken: 'refresh-2' });
    expect(await store.load(ref)).toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
    // Another tenant's connection opens as gone.
    expect(await store.load({ ...ref, orgId: b.orgId, workspaceId: b.workspaceIds[0] })).toBeNull();
  });
});
