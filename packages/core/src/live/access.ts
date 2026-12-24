// Who may follow a workspace's live stream, and on which topics (SPEC §8 "any read", §2.1, D-90).
//
// A stream is opened by a console session (cookie) or an API key. A session may follow a workspace
// of an organisation it is an active member of; a key only its own workspace. Topics are granted
// by the read permission behind them: a role's permission (SPEC §2.1) or a key's scope (D-39). The
// stream re-checks access while it is open, so a removed member or a revoked key stops receiving.

import { type Permission, roleCan } from '@weir/auth/authz';
import { apiKeys, isId, type WorkspaceId, withTenant, withUser, workspaces } from '@weir/db';
import { type ApiKeyScope, LIVE_TOPICS, type LiveTopic } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq } from 'drizzle-orm';
import type { AuthenticatedApiKey } from '../api-keys/authenticate';
import type { WorkspaceAccess } from '../identity/tenancy';
import {
  membershipQuery,
  resolveWorkspaceAccess,
  type SessionUser,
  userActor,
} from '../identity/tenancy';

export type LivePrincipal =
  | { kind: 'session'; role: string }
  | { kind: 'api_key'; scopes: readonly ApiKeyScope[] };

/** Console permission behind each topic. Approvals are steps of runs, so `runs:read`. */
const TOPIC_PERMISSION: Readonly<Record<LiveTopic, Permission>> = {
  events: 'events:read',
  runs: 'runs:read',
  approvals: 'runs:read',
  // Every member reads knowledge sources (SPEC §2.1 "read"); D-121.
  knowledge: 'runs:read',
  ledger: 'ledger:read',
  // Every member has a bell for their own notifications (FR-122, D-133).
  notifications: 'runs:read',
  // Replies being written are guest conversations, read like events (D-273).
  replies: 'events:read',
};

/** API key scopes that grant each topic (any one of them). `GET /v1/events/{id}` is `runs:read`. */
const TOPIC_SCOPES: Readonly<Record<LiveTopic, readonly ApiKeyScope[]>> = {
  events: ['runs:read'],
  runs: ['runs:read'],
  approvals: ['runs:read', 'approvals:write'],
  // No API exposes knowledge sources yet, so no key scope follows them (D-121).
  knowledge: [],
  ledger: ['ledger:read'],
  // Notifications belong to members; no key follows them (D-133).
  notifications: [],
  // No API reads a reply being written; widgets poll their signed replies endpoint (D-273).
  replies: [],
};

/** True if `principal` may follow `topic`. Unknown roles grant nothing (fail closed). */
export function canFollowTopic(principal: LivePrincipal, topic: LiveTopic): boolean {
  if (principal.kind === 'session') return roleCan(principal.role, TOPIC_PERMISSION[topic]);
  return TOPIC_SCOPES[topic].some((scope) => principal.scopes.includes(scope));
}

/** The requested topics `principal` may follow, in LIVE_TOPICS order. */
export function permittedLiveTopics(
  principal: LivePrincipal,
  requested: readonly LiveTopic[],
): LiveTopic[] {
  return LIVE_TOPICS.filter(
    (topic) => requested.includes(topic) && canFollowTopic(principal, topic),
  );
}

/**
 * The organisation, workspace and role for a session user's stream on `workspaceId`, or null when
 * the user is not an active member of the organisation that owns it (answer 404, never 403, so a
 * workspace ID reveals nothing about other tenants). The console URL names the organisation by
 * slug; the stream names only the workspace, so each of the user's memberships is tried in turn.
 */
export async function resolveLiveWorkspace(
  user: SessionUser,
  workspaceId: string,
): Promise<WorkspaceAccess | null> {
  if (!isId('usr', user.id) || !isId('ws', workspaceId)) return null;
  const userId = user.id;
  const id: WorkspaceId = workspaceId;
  return span('live.resolve_workspace', {}, async () => {
    const memberships = await withUser({ userId, actor: userActor(userId, user.name) }, (tx) =>
      membershipQuery(tx, userId),
    );
    for (const membership of memberships) {
      const [owned] = await withTenant(
        {
          orgId: membership.orgId,
          workspaceIds: [id],
          userId,
          actor: userActor(userId, user.name),
        },
        (tx) =>
          tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(and(eq(workspaces.id, id), eq(workspaces.orgId, membership.orgId)))
            .limit(1),
      );
      // Re-resolve through the console's own rules (role check, fail closed) once found.
      if (owned) return resolveWorkspaceAccess(user, membership.slug, id);
    }
    return null;
  });
}

/** True while `key` is still active and unexpired (re-checked by open streams, D-86). */
export async function isApiKeyUsable(key: AuthenticatedApiKey, now: Date): Promise<boolean> {
  const [row] = await withTenant(
    {
      orgId: key.orgId,
      workspaceIds: [key.workspaceId],
      actor: { kind: 'api_key', id: key.id, label: `API key ${key.prefix}` },
    },
    (tx) =>
      tx
        .select({ status: apiKeys.status, expiresAt: apiKeys.expiresAt })
        .from(apiKeys)
        .where(eq(apiKeys.id, key.id))
        .limit(1),
  );
  if (row?.status !== 'active') return false;
  return row.expiresAt === null || Date.parse(row.expiresAt) > now.getTime();
}
