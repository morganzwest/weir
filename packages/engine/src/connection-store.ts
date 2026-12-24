// Stored connections for HTTP steps and code steps' `weir.fetch` (SPEC §10 `connections`,
// SEC-03, D-17, D-106): read in the run's tenant, credentials opened with the vault for exactly
// this connection. Read-only: the engine never writes connections.

import {
  type ConnectionId,
  connections,
  isId,
  type OrgId,
  orgDataKeyStore,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { connectionSecretPurpose, connectionSecretSchema } from '@weir/schemas';
import { lazyVault, type Vault, VaultError, vaultFromEnv } from '@weir/vault';
import { and, eq } from 'drizzle-orm';

/** A connection ready to use. `headers` hold secrets: never log, store or return them. */
export interface ResolvedConnection {
  id: ConnectionId;
  name: string;
  baseUrl: string;
  headers: Readonly<Record<string, string>>;
}

interface ConnectionTenant {
  orgId: OrgId;
  workspaceId: WorkspaceId;
}

/** Finds connections of a workspace. */
export interface ConnectionResolver {
  /** The connection, or null when the workspace has none with this ID. */
  resolve(tenant: ConnectionTenant, connectionId: string): Promise<ResolvedConnection | null>;
}

/**
 * The connection exists but its credentials cannot be used: retryable when the key is not reachable
 * now, not retryable when the sealed value cannot be opened with it. Messages name no secret.
 */
export class ConnectionError extends Error {
  override readonly name = 'ConnectionError';
  readonly retryable: boolean;

  constructor(message: string, options: { retryable: boolean; cause?: unknown }) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
  }
}

export const CONNECTION_COPY = {
  unavailable: "Connection credentials can't be read right now.",
  unreadable: (name: string) =>
    `The credentials of the ${name} connection can't be opened. Ask an admin to enter them again.`,
} as const;

const ENGINE_ACTOR = { kind: 'system', id: 'engine', label: 'Engine' } as const;

/** Connections from the `connections` table, decrypted with `vault`. */
export function storedConnections(vault: Vault): ConnectionResolver {
  return {
    async resolve(tenant, connectionId) {
      if (!isId('conn', connectionId)) return null;
      const [row] = await withTenant(
        { orgId: tenant.orgId, workspaceIds: [tenant.workspaceId], actor: ENGINE_ACTOR },
        (tx) =>
          tx
            .select({
              id: connections.id,
              name: connections.name,
              baseUrl: connections.baseUrl,
              configEnc: connections.configEnc,
            })
            .from(connections)
            .where(
              and(
                eq(connections.id, connectionId),
                eq(connections.workspaceId, tenant.workspaceId),
              ),
            ),
      );
      if (!row) return null;
      let headers: Record<string, string>;
      try {
        const plaintext = await vault.decrypt(
          { orgId: tenant.orgId, purpose: connectionSecretPurpose(row.id) },
          row.configEnc,
        );
        headers = connectionSecretSchema.parse(JSON.parse(plaintext)).headers;
      } catch (error) {
        if (error instanceof VaultError && error.code === 'vault_unavailable') {
          throw new ConnectionError(CONNECTION_COPY.unavailable, { retryable: true, cause: error });
        }
        // Wrong key, tampered value or an unexpected shape: trying again will not help. The cause
        // is a VaultError or a parse error, neither of which carries the plaintext.
        throw new ConnectionError(CONNECTION_COPY.unreadable(row.name), {
          retryable: false,
          cause: error instanceof VaultError ? error : undefined,
        });
      }
      return { id: row.id, name: row.name, baseUrl: row.baseUrl, headers };
    },
  };
}

/**
 * The engine's vault: the KEK configured in the environment (WEIR_KEK_*, ADR 0002) over the
 * organisation data keys in `org_data_keys` (D-116), created on first use: an engine without a key
 * runs every other step, and steps that need credentials fail with a retryable "can't be read
 * right now" until the key is configured. `cv1` values sealed before T3.3 still open.
 */
export function engineVaultFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Vault {
  return lazyVault(() => vaultFromEnv(env, { keys: orgDataKeyStore() }));
}

/** Stored connections opened with the engine's vault ({@link engineVaultFromEnv}). */
export function connectionsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ConnectionResolver {
  return storedConnections(engineVaultFromEnv(env));
}
