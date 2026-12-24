// `GET /v1/me` (D-345): who and where the request's credential acts as. Any valid credential may
// ask; nothing here needs a scope. For an API key: its name, prefix and expiry. For a Weir CLI
// session: the person (their own name and email), their role and when the session ends.

import { apiKeys, schema, withTenant } from '@weir/db';
import { type ApiMe, NotFound, WEIR_CLI_CLIENT_NAME } from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, eq } from 'drizzle-orm';
import { type ApiCaller, apiKeyRequestContext } from '../api-keys/authenticate';
import { workspaceNames } from '../mcp-oauth/cli';

const { users } = schema;

export async function getMe(caller: ApiCaller): Promise<ApiMe> {
  const { tenant } = apiKeyRequestContext(caller);
  return span('api.me', { orgId: caller.orgId, workspaceId: caller.workspaceId }, async () => {
    const names = await workspaceNames(tenant, caller.workspaceId);
    if (!names) throw new NotFound('Workspace not found.');
    if (caller.kind === 'cli') {
      const [person] = await withTenant(tenant, (tx) =>
        tx
          .select({ id: users.id, name: users.name, email: users.email })
          .from(users)
          .where(eq(users.id, caller.userId))
          .limit(1),
      );
      return {
        credential: {
          kind: 'oauth',
          client: WEIR_CLI_CLIENT_NAME,
          grantId: caller.id,
          sessionExpiresAt: caller.sessionEndsAt,
        },
        person: person ?? { id: caller.userId, name: caller.userName, email: null },
        role: caller.role,
        organisation: names.org,
        workspace: names.workspace,
        scopes: caller.scopes,
      };
    }
    const [key] = await withTenant(tenant, (tx) =>
      tx
        .select({ name: apiKeys.name })
        .from(apiKeys)
        .where(and(eq(apiKeys.id, caller.id), eq(apiKeys.workspaceId, caller.workspaceId)))
        .limit(1),
    );
    return {
      credential: {
        kind: 'api_key',
        name: key?.name ?? caller.prefix,
        prefix: caller.prefix,
        expiresAt: caller.expiresAt,
      },
      person: null,
      role: null,
      organisation: names.org,
      workspace: names.workspace,
      scopes: caller.scopes,
    };
  });
}
