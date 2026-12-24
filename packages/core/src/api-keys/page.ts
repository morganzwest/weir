// Developers > API keys page data (T7.6, FR-110, D-41, D-86, D-161): the workspace's keys with the
// name of the member who created each, and the active contracts the create dialog's allow-list can
// name. Owners and admins only, like every key service.

import { roleCan } from '@weir/auth/authz';
import { schema, type WorkspaceId, withTenant } from '@weir/db';
import { type ApiKeySummary, Forbidden, NotFound } from '@weir/schemas';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { type ApiKeyManager, listApiKeys } from './manage';

const { contracts, members, users } = schema;

export interface ApiKeyRow extends ApiKeySummary {
  /** The creator's name while they are a member of the organisation, else null. */
  createdByName: string | null;
}

export interface ApiKeyContractOption {
  name: string;
  risk: 'low' | 'medium' | 'high';
}

export interface ApiKeysPage {
  keys: ApiKeyRow[];
  /** Active contracts of the workspace, by name. */
  contracts: ApiKeyContractOption[];
}

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

export async function getApiKeysPage(
  manager: ApiKeyManager,
  workspaceId: WorkspaceId,
): Promise<ApiKeysPage> {
  if (!roleCan(manager.role, 'api_keys:manage')) throw new Forbidden(FORBIDDEN);
  if (!manager.tenant.workspaceIds.includes(workspaceId))
    throw new NotFound('Workspace not found.');
  const keys = await listApiKeys(manager, workspaceId);
  return withTenant(manager.tenant, async (tx) => {
    const creators = [...new Set(keys.flatMap((key) => (key.createdBy ? [key.createdBy] : [])))];
    const names =
      creators.length === 0
        ? []
        : await tx
            .selectDistinct({ id: users.id, name: users.name })
            .from(members)
            .innerJoin(users, eq(users.id, members.userId))
            .where(inArray(members.userId, creators as never[]));
    const nameOf = new Map(names.map((row) => [row.id as string, row.name]));
    const active = await tx
      .select({ name: contracts.name, risk: contracts.risk })
      .from(contracts)
      .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.status, 'active')))
      .orderBy(asc(contracts.name));
    return {
      keys: keys.map((key) => ({
        ...key,
        createdByName: key.createdBy ? (nameOf.get(key.createdBy) ?? null) : null,
      })),
      contracts: active,
    };
  });
}
