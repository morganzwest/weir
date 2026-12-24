// Sealing and opening an MCP connection's credentials (SEC-03): the vault purpose is
// `mcp-connection:<id>`, under the organisation's own data key. Never log or return the result.

import type { TenantCtx } from '@weir/db';
import {
  type McpCredentials,
  mcpConnectionSecretPurpose,
  mcpCredentialsSchema,
} from '@weir/schemas';
import type { Vault } from '@weir/vault';

/** Opens a connection's sealed credentials. Never log or return the result. */
export async function openMcpCredentials(
  vault: Vault,
  tenant: Pick<TenantCtx, 'orgId'>,
  connectionId: string,
  configEnc: string,
): Promise<McpCredentials> {
  const plain = await vault.decrypt(
    { orgId: tenant.orgId, purpose: mcpConnectionSecretPurpose(connectionId) },
    configEnc,
  );
  return mcpCredentialsSchema.parse(JSON.parse(plain));
}

/** Seals a connection's credentials for `mcp_connections.config_enc`. */
export function sealMcpCredentials(
  vault: Vault,
  tenant: Pick<TenantCtx, 'orgId'>,
  connectionId: string,
  credentials: McpCredentials,
): Promise<string> {
  return vault.encrypt(
    { orgId: tenant.orgId, purpose: mcpConnectionSecretPurpose(connectionId) },
    JSON.stringify(credentials),
  );
}
