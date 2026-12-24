// Creating, listing and revoking API keys (FR-110, SEC-04, SEC-10, D-41, D-86). Owners and admins
// only (SPEC §2.1 "Model provider keys, API keys"). Every change writes the ledger in the same
// transaction. The secret is returned once, by createApiKey(), and never stored.

import { roleCan } from '@weir/auth/authz';
import {
  type ApiKeyId,
  apiKeys,
  contracts,
  isId,
  newId,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  API_KEY_SCOPES,
  type ApiKeySummary,
  apiKeyExpiresAt,
  apiKeyPrefix,
  Conflict,
  type CreateApiKeyInput,
  createApiKeySchema,
  Forbidden,
  NotFound,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { generateApiKeySecret, hashApiKeySecret, type RandomBytes } from './secret';

/** Who manages keys: their tenant context and the role read from their membership. */
export interface ApiKeyManager {
  tenant: TenantCtx;
  role: string;
}

export interface ApiKeyDeps {
  /** Defaults to the system clock. */
  now?: () => Date;
  /** Defaults to node:crypto randomBytes (tests only). */
  random?: RandomBytes;
}

export interface CreatedApiKey {
  key: ApiKeySummary;
  /** The whole secret. Show it once; it cannot be recovered (FR-110). */
  secret: string;
}

/** Same wording as the console's other refusals (CONVENTIONS §5); names no role or person. */
const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

/** Attempts at a globally unique prefix before giving up (a collision is a 1 in 2^40 event). */
const PREFIX_ATTEMPTS = 5;

const UNIQUE_VIOLATION = '23505';

function assertManager(manager: ApiKeyManager, workspaceId: WorkspaceId): void {
  if (!roleCan(manager.role, 'api_keys:manage')) throw new Forbidden(FORBIDDEN);
  if (!manager.tenant.workspaceIds.includes(workspaceId)) {
    throw new NotFound('Workspace not found.');
  }
}

/** Every column but the hash, which weir_app cannot read (migration 0004). */
const summaryColumns = {
  id: apiKeys.id,
  workspaceId: apiKeys.workspaceId,
  name: apiKeys.name,
  prefix: apiKeys.prefix,
  scopes: apiKeys.scopes,
  contractNames: apiKeys.contractNames,
  status: apiKeys.status,
  expiresAt: apiKeys.expiresAt,
  lastUsedAt: apiKeys.lastUsedAt,
  createdAt: apiKeys.createdAt,
  createdBy: apiKeys.createdBy,
  revokedAt: apiKeys.revokedAt,
  revokedBy: apiKeys.revokedBy,
};

interface SummaryRow {
  id: ApiKeyId;
  workspaceId: WorkspaceId;
  name: string;
  prefix: string;
  scopes: string[];
  contractNames: string[] | null;
  status: 'active' | 'revoked';
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  createdBy: UserId | null;
  revokedAt: string | null;
  revokedBy: UserId | null;
}

function toSummary(row: SummaryRow): ApiKeySummary {
  return {
    ...row,
    scopes: API_KEY_SCOPES.filter((scope) => row.scopes.includes(scope)),
  };
}

function pgCode(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code, constraint } = current as { code?: unknown; constraint?: unknown };
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = current.cause;
  }
  return {};
}

const isPrefixCollision = (error: unknown): boolean => {
  const { code, constraint } = pgCode(error);
  return code === UNIQUE_VIOLATION && constraint === 'api_keys_prefix_unique';
};

/** Inserts under a fresh secret, retrying (inside a savepoint) on the rare prefix collision. */
async function insertKey(
  tx: Tx,
  values: Omit<typeof apiKeys.$inferInsert, 'prefix' | 'secretHash'>,
  random: RandomBytes | undefined,
): Promise<{ row: SummaryRow; secret: string }> {
  for (let attempt = 1; ; attempt++) {
    const secret = generateApiKeySecret(random);
    try {
      const [row] = await tx.transaction((sp) =>
        sp
          .insert(apiKeys)
          .values({ ...values, prefix: apiKeyPrefix(secret), secretHash: hashApiKeySecret(secret) })
          .returning(summaryColumns),
      );
      if (!row) throw new Error('Inserting the API key returned no row.');
      return { row, secret };
    } catch (error) {
      if (attempt < PREFIX_ATTEMPTS && isPrefixCollision(error)) continue;
      throw error;
    }
  }
}

/**
 * The D-41 allow-list may name only active contracts of the key's workspace (deprecated ones are
 * refused anyway, so granting them would only mislead).
 */
async function assertActiveContracts(
  tx: Tx,
  workspaceId: WorkspaceId,
  names: readonly string[],
): Promise<void> {
  const rows = await tx
    .select({ name: contracts.name })
    .from(contracts)
    .where(
      and(
        eq(contracts.workspaceId, workspaceId),
        eq(contracts.status, 'active'),
        inArray(contracts.name, [...names]),
      ),
    );
  const found = new Set(rows.map((row) => row.name));
  const missing = names.filter((name) => !found.has(name));
  if (missing.length > 0) {
    throw new ValidationFailed(
      'The key could not be created. Fix the fields listed in errors and try again.',
      [
        {
          path: 'contractNames',
          message: `Not an active contract in this workspace: ${missing.join(', ')}.`,
        },
      ],
    );
  }
}

/**
 * Creates a key in `workspaceId` and returns it with its secret (FR-110). Throws Forbidden unless
 * the manager is an owner or admin, NotFound for a workspace outside their context, and
 * ValidationFailed for a bad name, scopes or expiry.
 */
export async function createApiKey(
  manager: ApiKeyManager,
  workspaceId: WorkspaceId,
  input: CreateApiKeyInput,
  deps: ApiKeyDeps = {},
): Promise<CreatedApiKey> {
  assertManager(manager, workspaceId);
  const parsed = createApiKeySchema.safeParse(input);
  if (!parsed.success) {
    throw new ValidationFailed(
      'The key could not be created. Fix the fields listed in errors and try again.',
      parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    );
  }
  const { name, scopes, expiresInDays, contractNames } = parsed.data;
  const now = (deps.now ?? (() => new Date()))();
  const { tenant } = manager;

  return span('api_key.create', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      if (contractNames !== null) await assertActiveContracts(tx, workspaceId, contractNames);
      const { row, secret } = await insertKey(
        tx,
        {
          id: newId('key'),
          orgId: tenant.orgId,
          workspaceId,
          name,
          scopes,
          expiresAt: apiKeyExpiresAt(now, expiresInDays),
          contractNames,
          createdBy: tenant.userId ?? null,
        },
        deps.random,
      );
      const key = toSummary(row);
      await append(tx, tenant, {
        workspaceId,
        type: 'key.created',
        actor: tenant.actor,
        subject: { kind: 'key', id: key.id },
        summary: `API key “${key.name}” created with ${key.scopes.join(', ')}`,
        payload: {
          name: key.name,
          prefix: key.prefix,
          scopes: key.scopes,
          expiresAt: key.expiresAt,
          contractNames: key.contractNames,
        },
      });
      return { key, secret };
    }),
  );
}

/** The workspace's keys, newest first. Never includes secrets or hashes. */
export async function listApiKeys(
  manager: ApiKeyManager,
  workspaceId: WorkspaceId,
): Promise<ApiKeySummary[]> {
  assertManager(manager, workspaceId);
  const rows = await withTenant(manager.tenant, (tx) =>
    tx
      .select(summaryColumns)
      .from(apiKeys)
      .where(eq(apiKeys.workspaceId, workspaceId))
      .orderBy(desc(apiKeys.createdAt), desc(apiKeys.id)),
  );
  return rows.map(toSummary);
}

/**
 * Revokes a key: requests using it fail with 401 from now on (FR-110). Throws NotFound when the
 * key is not in the workspace (or `keyId` is not a key ID) and Conflict when it is already revoked.
 */
export async function revokeApiKey(
  manager: ApiKeyManager,
  workspaceId: WorkspaceId,
  keyId: string,
  deps: Pick<ApiKeyDeps, 'now'> = {},
): Promise<ApiKeySummary> {
  assertManager(manager, workspaceId);
  // Untrusted input (a form or URL value): anything that is not a key ID is simply not found.
  if (!isId('key', keyId)) throw new NotFound('API key not found.');
  const now = (deps.now ?? (() => new Date()))();
  const { tenant } = manager;

  return span('api_key.revoke', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const [current] = await tx
        .select({ status: apiKeys.status })
        .from(apiKeys)
        .where(and(eq(apiKeys.id, keyId), eq(apiKeys.workspaceId, workspaceId)))
        .for('update');
      if (!current) throw new NotFound('API key not found.');
      if (current.status === 'revoked') throw new Conflict('This API key is already revoked.');

      const [row] = await tx
        .update(apiKeys)
        .set({
          status: 'revoked',
          revokedAt: now.toISOString(),
          revokedBy: tenant.userId ?? null,
        })
        .where(eq(apiKeys.id, keyId))
        .returning(summaryColumns);
      if (!row) throw new NotFound('API key not found.');
      const key = toSummary(row);
      await append(tx, tenant, {
        workspaceId,
        type: 'key.revoked',
        actor: tenant.actor,
        subject: { kind: 'key', id: key.id },
        summary: `API key “${key.name}” revoked`,
        payload: { name: key.name, prefix: key.prefix },
      });
      return key;
    }),
  );
}
