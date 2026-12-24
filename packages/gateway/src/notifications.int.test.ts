// The FR-24 blocked-event notification (D-29, D-32, D-133) raised by gateway.publish() inside its
// transaction: owners and admins of the organisation get "Guardrail blocked an event", repeats of
// the same block coalesce while unread, test and accepted events raise nothing, and a failing
// notifier rolls the publish back. Real infra/postgres image, roles and migrations.

import {
  closeDatabase,
  configureDatabase,
  newId,
  type OrgId,
  runMigrations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { createFakeClock, startPostgres, type TestPostgres } from '@weir/testing';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { publish } from './publish';
import { insertDefaultPolicy } from './store';
import type { GatewayDeps, PublishInput } from './types';

const clock = createFakeClock('2026-12-05T10:00:00.000Z');
const deps: GatewayDeps = { clock };

type Role = 'owner' | 'admin' | 'builder' | 'viewer';

interface Tenant {
  orgId: OrgId;
  ws: WorkspaceId;
  ctx: TenantCtx;
  users: Record<Role, UserId>;
}

let pg: TestPostgres;

async function makeTenant(name: string): Promise<Tenant> {
  const orgId = newId('org');
  const ws = newId('ws');
  const users = {
    owner: newId('usr'),
    admin: newId('usr'),
    builder: newId('usr'),
    viewer: newId('usr'),
  };
  const ctx: TenantCtx = {
    orgId,
    workspaceIds: [ws],
    userId: users.builder,
    actor: { kind: 'human', id: users.builder, label: 'Sam Tester' },
  };
  await withTenant(ctx, async (tx) => {
    await tx.execute(
      sql`insert into organisations (id, name, slug) values (${orgId}, ${name}, ${`${name}-${orgId}`})`,
    );
    await tx.execute(
      sql`insert into workspaces (id, org_id, name) values (${ws}, ${orgId}, 'Production')`,
    );
    await insertDefaultPolicy(tx, { orgId, workspaceId: ws });
    for (const [role, id] of Object.entries(users)) {
      await tx.insert(schema.users).values({ id, name: role, email: `${role}@${orgId}.test` });
      await tx.insert(schema.members).values({ id: newId('mem'), orgId, userId: id, role });
    }
  });
  return { orgId, ws, ctx, users };
}

/** A human event with no session principal: Authentication blocks it. */
function unauthenticated(t: Tenant, patch: Partial<PublishInput> = {}): PublishInput {
  return {
    workspaceId: t.ws,
    name: 'guest.checkin.requested',
    data: { reservationId: 'AA-24811' },
    source: { kind: 'human', id: t.users.builder, label: 'Sam Tester' },
    principal: null,
    ...patch,
  };
}

async function bell(t: Tenant, userId: UserId) {
  return withTenant({ ...t.ctx, userId }, (tx) =>
    tx
      .select({
        kind: schema.notifications.kind,
        title: schema.notifications.title,
        body: schema.notifications.body,
        href: schema.notifications.href,
        createdAt: schema.notifications.createdAt,
      })
      .from(schema.notifications)
      .orderBy(schema.notifications.createdAt),
  );
}

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
});

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('publish: blocked-event notifications (FR-24, D-133)', () => {
  it('tells owners and admins, with the prototype words and a link to the event', async () => {
    const t = await makeTenant('blocked');
    const result = await publish(t.ctx, unauthenticated(t), deps);
    expect(result.accepted).toBe(false);
    for (const role of ['owner', 'admin'] as const) {
      expect(await bell(t, t.users[role])).toEqual([
        {
          kind: 'event_blocked',
          title: 'Guardrail blocked an event',
          body: `guest.checkin.requested: ${result.event.reason}`,
          href: `events?event=${result.event.id}`,
          createdAt: result.event.ts,
        },
      ]);
    }
    expect(await bell(t, t.users.builder)).toEqual([]);
    expect(await bell(t, t.users.viewer)).toEqual([]);
  });

  it('coalesces repeats of the same block while unread', async () => {
    const t = await makeTenant('flood');
    for (let i = 0; i < 5; i += 1) await publish(t.ctx, unauthenticated(t), deps);
    expect(await bell(t, t.users.owner)).toHaveLength(1);
    await publish(t.ctx, unauthenticated(t, { name: 'guest.checkout.requested' }), deps);
    expect(await bell(t, t.users.owner)).toHaveLength(2);
  });

  it('raises nothing for accepted or test events', async () => {
    const t = await makeTenant('quiet');
    const ok = await publish(
      t.ctx,
      unauthenticated(t, { principal: { kind: 'session', userId: t.users.builder } }),
      deps,
    );
    expect(ok.accepted).toBe(true);
    const test = await publish(t.ctx, unauthenticated(t, { test: true }), deps);
    expect(test.accepted).toBe(false);
    expect(await bell(t, t.users.owner)).toEqual([]);
  });

  it('uses an injected notifier, and rolls the publish back when it fails', async () => {
    const t = await makeTenant('notifier');
    const seen: string[] = [];
    await publish(t.ctx, unauthenticated(t), {
      clock,
      notifier: {
        notify: async (_tx, _tenant, input) => {
          seen.push(input.notice.kind);
          return [];
        },
      },
    });
    expect(seen).toEqual(['event_blocked']);
    expect(await bell(t, t.users.owner)).toEqual([]);

    await expect(
      publish(t.ctx, unauthenticated(t), {
        clock,
        notifier: {
          notify: async () => {
            throw new Error('bell down');
          },
        },
      }),
    ).rejects.toThrow('bell down');
    const events = await withTenant(t.ctx, (tx) =>
      tx.select().from(schema.events).where(eq(schema.events.workspaceId, t.ws)),
    );
    expect(events).toHaveLength(1);
  });
});
