// Tenant context and the single entry point for database access (BUILD_PLAN §3.1, SEC-01, SEC-02).

import { sql } from 'drizzle-orm';
import { appDatabase, type Tx } from './client';
import { InvalidIdError, isId, type OrgId, type UserId, type WorkspaceId } from './ids';

/** Who is acting (FR-90 `actor {kind, id, label}`). Recorded by the ledger, not by RLS. */
export interface Actor {
  readonly kind: string;
  readonly id: string;
  readonly label: string;
}

export interface TenantCtx {
  orgId: OrgId;
  workspaceIds: WorkspaceId[];
  userId?: UserId;
  actor: Actor;
}

/**
 * Re-checks the IDs at runtime: brands are compile-time only, and a stray comma in a workspace ID
 * would change the meaning of `app.workspace_ids`.
 */
function assertTenantCtx(ctx: TenantCtx): void {
  if (!isId('org', ctx.orgId)) {
    throw new InvalidIdError('org');
  }
  if (!ctx.workspaceIds.every((id) => isId('ws', id))) {
    throw new InvalidIdError('ws');
  }
  if (ctx.userId !== undefined && !isId('usr', ctx.userId)) {
    throw new InvalidIdError('usr');
  }
}

/**
 * Runs `fn` in a transaction on the weir_app pool with the tenant settings that RLS policies
 * read: `app.org_id`, `app.workspace_ids` (comma separated) and `app.user_id`. The settings are
 * transaction-local (`set_config(..., true)`), so they never leak to the next user of the pooled
 * connection. Commits when `fn` resolves, rolls back when it throws.
 */
export async function withTenant<T>(ctx: TenantCtx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  assertTenantCtx(ctx);
  const db = await appDatabase();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${ctx.orgId}, true),
                                set_config('app.workspace_ids', ${ctx.workspaceIds.join(',')}, true),
                                set_config('app.user_id', ${ctx.userId ?? ''}, true)`);
    const queue: Deferred[] = [];
    deferred.set(tx, queue);
    try {
      const value = await fn(tx);
      // Work registered while flushing (by deferred work itself) runs too, after the rest.
      for (let work = queue.shift(); work; work = queue.shift()) await work();
      return value;
    } finally {
      deferred.delete(tx);
    }
  });
}

type Deferred = () => Promise<void>;
const deferred = new WeakMap<Tx, Deferred[]>();

/**
 * Runs `work` at the end of the withTenant() transaction `tx`, after its body and before COMMIT,
 * in registration order (D-179). For statements that take a contended lock held until the
 * transaction ends, such as ledger appends under the per-workspace ledger lock: deferred, the lock
 * is held only for the append and the commit, not for the rest of the transaction. Work that
 * throws rolls the transaction back; when the body throws, nothing deferred runs. Outside a
 * withTenant() body (another transaction object), `work` runs at once.
 */
export function beforeCommit(tx: Tx, work: Deferred): Promise<void> {
  const queue = deferred.get(tx);
  if (!queue) return work();
  queue.push(work);
  return Promise.resolve();
}

export interface UserCtx {
  userId: UserId;
  actor: Actor;
}

/**
 * Runs `fn` in a transaction scoped to one signed-in user rather than one organisation: only
 * `app.user_id` is set. RLS then shows the user's own memberships and the organisations they are an
 * active member of, and nothing else (D-81). Use it to resolve which organisation a request may
 * enter (the switcher, FR-03); do all tenant work in withTenant().
 */
export async function withUser<T>(ctx: UserCtx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!isId('usr', ctx.userId)) {
    throw new InvalidIdError('usr');
  }
  const db = await appDatabase();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', '', true),
                                set_config('app.workspace_ids', '', true),
                                set_config('app.user_id', ${ctx.userId}, true)`);
    return fn(tx);
  });
}
