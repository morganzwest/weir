// Connections (SPEC §10 `connections`, SEC-03, SEC-10, D-17, D-106): a base URL plus credential
// headers that HTTP steps and code steps use. Creating one needs Owner or Admin (the §2.1 "API
// keys" row; Developers > Connections, T7.6) and writes the ledger in the same transaction; any
// member of the workspace may list them (builders pick them in the HTTP step inspector). Header
// values are sealed by the vault before they reach the database and are never returned.

import { roleCan } from '@weir/auth/authz';
import {
  type ConnectionId,
  connections,
  newId,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  type ConnectionSummary,
  type CreateConnectionInput,
  connectionSecretPurpose,
  createConnectionSchema,
  Forbidden,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import type { Vault } from '@weir/vault';
import { asc, eq } from 'drizzle-orm';

/** Who manages connections: their tenant context and the role read from their membership. */
export interface ConnectionManager {
  tenant: TenantCtx;
  role: string;
}

export interface ConnectionDeps {
  /** Seals the credential headers (SEC-03). */
  vault: Vault;
}

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

function assertWorkspace(tenant: TenantCtx, workspaceId: WorkspaceId): void {
  if (!tenant.workspaceIds.includes(workspaceId)) throw new NotFound('Workspace not found.');
}

const summaryColumns = {
  id: connections.id,
  workspaceId: connections.workspaceId,
  kind: connections.kind,
  name: connections.name,
  baseUrl: connections.baseUrl,
  headerNames: connections.headerNames,
  createdAt: connections.createdAt,
  createdBy: connections.createdBy,
};

interface SummaryRow {
  id: ConnectionId;
  workspaceId: WorkspaceId;
  kind: 'http';
  name: string;
  baseUrl: string;
  headerNames: string[];
  createdAt: string;
  createdBy: UserId | null;
}

const toSummary = (row: SummaryRow): ConnectionSummary => ({ ...row });

/**
 * Creates a connection in `workspaceId` (D-17). Throws Forbidden unless the manager is an owner or
 * admin, NotFound for a workspace outside their context, and ValidationFailed for a bad name, base
 * URL or headers. The header values are sealed for this connection only.
 */
export async function createConnection(
  manager: ConnectionManager,
  workspaceId: WorkspaceId,
  input: CreateConnectionInput,
  deps: ConnectionDeps,
): Promise<ConnectionSummary> {
  if (!roleCan(manager.role, 'api_keys:manage')) throw new Forbidden(FORBIDDEN);
  assertWorkspace(manager.tenant, workspaceId);
  const parsed = createConnectionSchema.safeParse(input);
  if (!parsed.success) {
    // Issue messages never contain header values (the schema's messages are fixed copy).
    throw new ValidationFailed(
      'The connection could not be created. Fix the fields listed in errors and try again.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  const { name, kind, baseUrl, headers } = parsed.data;
  const { tenant } = manager;
  const id = newId('conn');
  const configEnc = await deps.vault.encrypt(
    { orgId: tenant.orgId, purpose: connectionSecretPurpose(id) },
    JSON.stringify({ headers }),
  );

  return span('connection.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [row] = await tx
        .insert(connections)
        .values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          kind,
          name,
          baseUrl,
          headerNames: Object.keys(headers),
          configEnc,
          createdBy: tenant.userId ?? null,
        })
        .returning(summaryColumns);
      if (!row) throw new Error('Inserting the connection returned no row.');
      const connection = toSummary(row);
      await append(tx, tenant, {
        workspaceId,
        type: 'connection.created',
        actor: tenant.actor,
        subject: { kind: 'connection', id },
        summary: `Connection “${name}” created`,
        payload: { name, kind, host: new URL(baseUrl).host, headerNames: connection.headerNames },
      });
      return connection;
    }),
  );
}

/** The workspace's connections by name, for any member. Never includes credentials. */
export async function listConnections(
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
): Promise<ConnectionSummary[]> {
  assertWorkspace(tenant, workspaceId);
  const rows = await withTenant(tenant, (tx) =>
    tx
      .select(summaryColumns)
      .from(connections)
      .where(eq(connections.workspaceId, workspaceId))
      .orderBy(asc(connections.name), asc(connections.id)),
  );
  return rows.map(toSummary);
}
