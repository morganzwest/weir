// Contracts service (SPEC FR-30..32, D-41, D-95, D-115): create, publish a new immutable version,
// deprecate and reactivate, and grant or revoke a contract to agents and API keys. Every change
// writes its ledger entry in the same transaction (golden rule 3), and every database access goes
// through withTenant() (golden rule 1). Summaries name no person (D-95); change notes, which may,
// stay in the redactable payload.

import { authorize } from '@weir/auth/authz';
import {
  type AgentId,
  type ApiKeyId,
  agentContracts,
  agents,
  apiKeys,
  type ContractId,
  contracts,
  contractVersions,
  isId,
  newId,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { contractSchemaHash, contractValidator } from '@weir/gateway';
import { append } from '@weir/ledger';
import {
  CONTRACT_COPY,
  CONTRACT_RISK_RANK,
  Conflict,
  type ContractDetail,
  type ContractRisk,
  type CreateContractInput,
  contractJsonSchema,
  createContractSchema,
  type GrantContractInput,
  grantContractSchema,
  NotFound,
  type PublishContractVersionInput,
  publishContractVersionSchema,
  ValidationFailed,
} from '@weir/schemas';
import { span } from '@weir/telemetry';
import { and, asc, eq, isNull, ne } from 'drizzle-orm';
import { recordAgentVersion } from '../agents/versions';
import { parseInput } from '../flows/access';
import { assertContractAccess, assertContractId, type ContractActor } from './access';
import { loadContractDetail } from './query';

const UNIQUE_VIOLATION = '23505';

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

const userOf = (tenant: TenantCtx): UserId | null => tenant.userId ?? null;

/** The generated schema, its hash, and proof that Ajv compiles it (FR-22 #2, D-115). */
function buildSchema(name: string, fields: Parameters<typeof contractJsonSchema>[1]) {
  const jsonSchema = contractJsonSchema(name, fields);
  const schemaHash = contractSchemaHash(jsonSchema);
  // Throws if Ajv refuses it in strict mode, which a generated schema never should.
  contractValidator(schemaHash, jsonSchema);
  return { jsonSchema, schemaHash };
}

interface LockedContract {
  id: ContractId;
  name: string;
  currentVersion: number;
  risk: ContractRisk;
  approvalPolicy: string;
  status: 'active' | 'deprecated';
}

/** The contract, locked for the rest of the transaction. */
async function lockContract(
  tx: Tx,
  workspaceId: WorkspaceId,
  contractId: ContractId,
): Promise<LockedContract> {
  const [row] = await tx
    .select({
      id: contracts.id,
      name: contracts.name,
      currentVersion: contracts.currentVersion,
      risk: contracts.risk,
      approvalPolicy: contracts.approvalPolicy,
      status: contracts.status,
    })
    .from(contracts)
    .where(and(eq(contracts.id, contractId), eq(contracts.workspaceId, workspaceId)))
    .for('update');
  if (!row) throw new NotFound(CONTRACT_COPY.notFound);
  return row;
}

async function detailOrThrow(tx: Tx, workspaceId: WorkspaceId, contractId: ContractId) {
  const detail = await loadContractDetail(tx, workspaceId, contractId);
  if (!detail) throw new NotFound(CONTRACT_COPY.notFound);
  return detail;
}

function confirmHighRisk(
  contract: { risk: ContractRisk },
  input: { confirmHighRisk?: boolean | undefined },
): void {
  if (contract.risk === 'high' && input.confirmHighRisk !== true) {
    throw new ValidationFailed(CONTRACT_COPY.confirmHighRisk, [
      { path: 'confirmHighRisk', message: CONTRACT_COPY.confirmHighRisk },
    ]);
  }
}

/**
 * Creates a contract with version 1 ("First version") and writes `contract.published`
 * (agents-pages §4). Needs `contracts:publish`.
 */
export async function createContract(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  input: CreateContractInput,
): Promise<ContractDetail> {
  assertContractAccess(actor, workspaceId, 'contracts:publish');
  const parsed = parseInput(
    createContractSchema,
    input,
    'The contract could not be created. Fix the fields listed in errors and try again.',
  );
  const { jsonSchema, schemaHash } = buildSchema(parsed.name, parsed.fields);
  const { tenant } = actor;
  try {
    return await span('contract.create', { orgId: tenant.orgId, workspaceId }, () =>
      withTenant(tenant, async (tx) => {
        const [taken] = await tx
          .select({ id: contracts.id })
          .from(contracts)
          .where(and(eq(contracts.workspaceId, workspaceId), eq(contracts.name, parsed.name)));
        if (taken) throw new Conflict(CONTRACT_COPY.nameTaken);
        const id = newId('ctr');
        await tx.insert(contracts).values({
          id,
          orgId: tenant.orgId,
          workspaceId,
          name: parsed.name,
          currentVersion: 1,
          risk: parsed.risk,
          approvalPolicy: parsed.approvalPolicy,
          createdBy: userOf(tenant),
        });
        await tx.insert(contractVersions).values({
          contractId: id,
          version: 1,
          orgId: tenant.orgId,
          workspaceId,
          title: parsed.title,
          description: parsed.description,
          fields: parsed.fields,
          jsonSchema: jsonSchema as unknown as Record<string, unknown>,
          schemaHash,
          note: CONTRACT_COPY.firstVersionNote,
          publishedBy: userOf(tenant),
        });
        await append(tx, tenant, {
          workspaceId,
          type: 'contract.published',
          actor: tenant.actor,
          subject: { kind: 'contract', id },
          summary: `${parsed.name} v1 created`,
          payload: {
            version: 1,
            title: parsed.title,
            schemaHash,
            fields: parsed.fields.map((f) => f.name),
            risk: parsed.risk,
            approvalPolicy: parsed.approvalPolicy,
            note: CONTRACT_COPY.firstVersionNote,
          },
        });
        return detailOrThrow(tx, workspaceId, id);
      }),
    );
  } catch (error) {
    const { code, constraint } = pgCode(error);
    if (code === UNIQUE_VIOLATION && constraint === 'contracts_workspace_name_unique') {
      throw new Conflict(CONTRACT_COPY.nameTaken, { cause: error });
    }
    throw error;
  }
}

/**
 * Publishes the next version (FR-31). Earlier versions stay valid for callers that pin them
 * (D-115). Risk and approval policy may change with it (agents#18); lowering a high-risk contract
 * needs `confirmRiskDowngrade`. Needs `contracts:publish` and the version the editor started from.
 */
export async function publishContractVersion(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  input: PublishContractVersionInput,
): Promise<ContractDetail> {
  assertContractAccess(actor, workspaceId, 'contracts:publish');
  assertContractId(contractId);
  const parsed = parseInput(
    publishContractVersionSchema,
    input,
    'The version could not be published. Fix the fields listed in errors and try again.',
  );
  const { tenant } = actor;
  return span('contract.publish', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await lockContract(tx, workspaceId, contractId);
      if (contract.status === 'deprecated') throw new Conflict(CONTRACT_COPY.deprecated);
      if (contract.currentVersion !== parsed.expectedVersion) {
        throw new Conflict(CONTRACT_COPY.versionConflict(contract.currentVersion));
      }
      const risk = parsed.risk ?? contract.risk;
      const approvalPolicy = parsed.approvalPolicy ?? contract.approvalPolicy;
      if (
        contract.risk === 'high' &&
        CONTRACT_RISK_RANK[risk] < CONTRACT_RISK_RANK.high &&
        parsed.confirmRiskDowngrade !== true
      ) {
        throw new ValidationFailed(CONTRACT_COPY.confirmRiskDowngrade, [
          { path: 'confirmRiskDowngrade', message: CONTRACT_COPY.confirmRiskDowngrade },
        ]);
      }
      const { jsonSchema, schemaHash } = buildSchema(contract.name, parsed.fields);
      const [live] = await tx
        .select({
          title: contractVersions.title,
          description: contractVersions.description,
          schemaHash: contractVersions.schemaHash,
        })
        .from(contractVersions)
        .where(
          and(
            eq(contractVersions.contractId, contractId),
            eq(contractVersions.version, contract.currentVersion),
          ),
        );
      if (
        live &&
        live.title === parsed.title &&
        live.description === parsed.description &&
        live.schemaHash === schemaHash &&
        risk === contract.risk &&
        approvalPolicy === contract.approvalPolicy
      ) {
        throw new Conflict(CONTRACT_COPY.nothingToPublish(contract.currentVersion));
      }

      const version = contract.currentVersion + 1;
      await tx.insert(contractVersions).values({
        contractId,
        version,
        orgId: tenant.orgId,
        workspaceId,
        title: parsed.title,
        description: parsed.description,
        fields: parsed.fields,
        jsonSchema: jsonSchema as unknown as Record<string, unknown>,
        schemaHash,
        note: parsed.note,
        publishedBy: userOf(tenant),
      });
      await tx
        .update(contracts)
        .set({ currentVersion: version, risk, approvalPolicy })
        .where(eq(contracts.id, contractId));

      const policyChanged = risk !== contract.risk || approvalPolicy !== contract.approvalPolicy;
      await append(tx, tenant, {
        workspaceId,
        type: 'contract.published',
        actor: tenant.actor,
        subject: { kind: 'contract', id: contractId },
        summary: `${contract.name} v${version} published`,
        payload: {
          version,
          title: parsed.title,
          schemaHash,
          fields: parsed.fields.map((f) => f.name),
          risk,
          approvalPolicy,
          note: parsed.note,
          ...(policyChanged
            ? { before: { risk: contract.risk, approvalPolicy: contract.approvalPolicy } }
            : {}),
        },
      });
      return detailOrThrow(tx, workspaceId, contractId);
    }),
  );
}

async function setDeprecated(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  deprecated: boolean,
): Promise<ContractDetail> {
  assertContractAccess(actor, workspaceId, 'contracts:write');
  assertContractId(contractId);
  const { tenant } = actor;
  const name = deprecated ? 'contract.deprecate' : 'contract.reactivate';
  return span(name, { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await lockContract(tx, workspaceId, contractId);
      if (deprecated && contract.status === 'deprecated') {
        throw new Conflict(CONTRACT_COPY.alreadyDeprecated);
      }
      if (!deprecated && contract.status === 'active') {
        throw new Conflict(CONTRACT_COPY.notDeprecated);
      }
      await tx
        .update(contracts)
        .set({ status: deprecated ? 'deprecated' : 'active' })
        .where(eq(contracts.id, contractId));
      await append(tx, tenant, {
        workspaceId,
        type: deprecated ? 'contract.deprecated' : 'contract.reactivated',
        actor: tenant.actor,
        subject: { kind: 'contract', id: contractId },
        summary: `${contract.name} ${deprecated ? 'deprecated' : 'reactivated'}`,
        payload: { version: contract.currentVersion },
      });
      return detailOrThrow(tx, workspaceId, contractId);
    }),
  );
}

/** The gateway refuses new calls; runs in flight finish (agents-pages §5). `contracts:write`. */
export function deprecateContract(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
): Promise<ContractDetail> {
  return setDeprecated(actor, workspaceId, contractId, true);
}

/** Granted agents and keys can call it again. `contracts:write`. */
export function reactivateContract(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
): Promise<ContractDetail> {
  return setDeprecated(actor, workspaceId, contractId, false);
}

function assertAgentId(agentId: string): asserts agentId is AgentId {
  if (!isId('ag', agentId)) throw new NotFound(CONTRACT_COPY.agentInvalid);
}

/** The agent must exist in the workspace and not be deleted (D-12, D-120). */
async function assertAgentExists(tx: Tx, workspaceId: WorkspaceId, agentId: AgentId) {
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(eq(agents.id, agentId), eq(agents.workspaceId, workspaceId), isNull(agents.deletedAt)),
    );
  if (!agent) throw new NotFound(CONTRACT_COPY.agentInvalid);
}

/**
 * Grants a contract to an agent (FR-32). A high-risk contract needs `confirmHighRisk: true`; a
 * deprecated one cannot be granted; the agent must exist and not be deleted (D-120). Needs
 * `contracts:write`.
 */
export async function grantContractToAgent(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  agentId: string,
  input: GrantContractInput = {},
): Promise<ContractDetail> {
  assertContractAccess(actor, workspaceId, 'contracts:write');
  assertContractId(contractId);
  assertAgentId(agentId);
  const parsed = parseInput(grantContractSchema, input, 'The grant is not valid.');
  const { tenant } = actor;
  return span('contract.grant_agent', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await lockContract(tx, workspaceId, contractId);
      if (contract.status === 'deprecated') throw new Conflict(CONTRACT_COPY.deprecated);
      await assertAgentExists(tx, workspaceId, agentId);
      confirmHighRisk(contract, parsed);
      const inserted = await tx
        .insert(agentContracts)
        .values({
          agentId,
          contractId,
          orgId: tenant.orgId,
          workspaceId,
          grantedBy: userOf(tenant),
        })
        .onConflictDoNothing()
        .returning({ agentId: agentContracts.agentId });
      if (inserted.length === 0) throw new Conflict(CONTRACT_COPY.alreadyGranted);
      await append(tx, tenant, {
        workspaceId,
        type: 'contract.access',
        actor: tenant.actor,
        subject: { kind: 'contract', id: contractId },
        summary: `${contract.name} granted to an agent`,
        payload: {
          grantee: { kind: 'agent', id: agentId },
          granted: true,
          risk: contract.risk,
          ...(contract.risk === 'high' ? { confirmedHighRisk: true } : {}),
        },
      });
      await recordAgentVersion(tx, tenant, { workspaceId, agentId, change: 'access' });
      return detailOrThrow(tx, workspaceId, contractId);
    }),
  );
}

/** Revokes an agent's grant (FR-32); no confirmation. Needs `contracts:write`. */
export async function revokeContractFromAgent(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  agentId: string,
): Promise<ContractDetail> {
  assertContractAccess(actor, workspaceId, 'contracts:write');
  assertContractId(contractId);
  assertAgentId(agentId);
  const { tenant } = actor;
  return span('contract.revoke_agent', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await lockContract(tx, workspaceId, contractId);
      const deleted = await tx
        .delete(agentContracts)
        .where(and(eq(agentContracts.contractId, contractId), eq(agentContracts.agentId, agentId)))
        .returning({ agentId: agentContracts.agentId });
      if (deleted.length === 0) throw new Conflict(CONTRACT_COPY.notGranted);
      await append(tx, tenant, {
        workspaceId,
        type: 'contract.access',
        actor: tenant.actor,
        subject: { kind: 'contract', id: contractId },
        summary: `${contract.name} revoked from an agent`,
        payload: { grantee: { kind: 'agent', id: agentId }, granted: false, risk: contract.risk },
      });
      await recordAgentVersion(tx, tenant, { workspaceId, agentId, change: 'access' });
      return detailOrThrow(tx, workspaceId, contractId);
    }),
  );
}

/** An API key's contract allow-list after a grant or revoke (D-41). */
export interface ApiKeyContractAccess {
  keyId: string;
  /** Null means every active contract. */
  contractNames: string[] | null;
}

interface LockedKey {
  id: ApiKeyId;
  prefix: string;
  scopes: string[];
  contractNames: string[] | null;
  status: 'active' | 'revoked';
}

async function lockKey(tx: Tx, workspaceId: WorkspaceId, keyId: string): Promise<LockedKey> {
  if (!isId('key', keyId)) throw new NotFound(CONTRACT_COPY.keyNotFound);
  const [row] = await tx
    .select({
      id: apiKeys.id,
      prefix: apiKeys.prefix,
      scopes: apiKeys.scopes,
      contractNames: apiKeys.contractNames,
      status: apiKeys.status,
    })
    .from(apiKeys)
    .where(and(eq(apiKeys.id, keyId), eq(apiKeys.workspaceId, workspaceId)))
    .for('update');
  if (!row) throw new NotFound(CONTRACT_COPY.keyNotFound);
  if (row.status !== 'active') throw new Conflict(CONTRACT_COPY.keyRevoked);
  return row;
}

async function setKeyContracts(
  tx: Tx,
  tenant: TenantCtx,
  workspaceId: WorkspaceId,
  key: LockedKey,
  contract: LockedContract,
  contractNames: string[],
  granted: boolean,
): Promise<ApiKeyContractAccess> {
  await tx.update(apiKeys).set({ contractNames }).where(eq(apiKeys.id, key.id));
  await append(tx, tenant, {
    workspaceId,
    type: 'contract.access',
    actor: tenant.actor,
    subject: { kind: 'contract', id: contract.id },
    summary: `${contract.name} ${granted ? 'granted to' : 'revoked from'} API key ${key.prefix}`,
    payload: {
      grantee: { kind: 'api_key', id: key.id, prefix: key.prefix },
      granted,
      contractNames,
      risk: contract.risk,
      ...(granted && contract.risk === 'high' ? { confirmedHighRisk: true } : {}),
    },
  });
  return { keyId: key.id, contractNames };
}

/**
 * Adds a contract to an API key's allow-list (D-41). A key without a list can already call every
 * active contract. High-risk contracts need `confirmHighRisk: true`. Needs `api_keys:manage`,
 * because it changes what a key can do.
 */
export async function grantContractToApiKey(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  keyId: string,
  input: GrantContractInput = {},
): Promise<ApiKeyContractAccess> {
  authorize(actor, 'api_keys:manage');
  assertContractAccess(actor, workspaceId);
  assertContractId(contractId);
  const parsed = parseInput(grantContractSchema, input, 'The grant is not valid.');
  const { tenant } = actor;
  return span('contract.grant_key', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await lockContract(tx, workspaceId, contractId);
      const key = await lockKey(tx, workspaceId, keyId);
      if (contract.status === 'deprecated') throw new Conflict(CONTRACT_COPY.deprecated);
      if (!key.scopes.includes('contracts:call')) {
        throw new ValidationFailed(CONTRACT_COPY.keyNoScope, [
          { path: 'keyId', message: CONTRACT_COPY.keyNoScope },
        ]);
      }
      if (key.contractNames === null) throw new Conflict(CONTRACT_COPY.keyAllContracts);
      if (key.contractNames.includes(contract.name)) {
        throw new Conflict(CONTRACT_COPY.alreadyGranted);
      }
      confirmHighRisk(contract, parsed);
      const names = [...key.contractNames, contract.name].sort();
      return setKeyContracts(tx, tenant, workspaceId, key, contract, names, true);
    }),
  );
}

/**
 * Removes a contract from an API key (D-41). A key that could call every active contract is
 * restricted to every other active contract; the last contract cannot be removed (revoke the key
 * instead). Needs `api_keys:manage`.
 */
export async function revokeContractFromApiKey(
  actor: ContractActor,
  workspaceId: WorkspaceId,
  contractId: string,
  keyId: string,
): Promise<ApiKeyContractAccess> {
  authorize(actor, 'api_keys:manage');
  assertContractAccess(actor, workspaceId);
  assertContractId(contractId);
  const { tenant } = actor;
  return span('contract.revoke_key', { orgId: tenant.orgId, workspaceId }, () =>
    withTenant(tenant, async (tx) => {
      const contract = await lockContract(tx, workspaceId, contractId);
      const key = await lockKey(tx, workspaceId, keyId);
      let current = key.contractNames;
      if (current === null) {
        const others = await tx
          .select({ name: contracts.name })
          .from(contracts)
          .where(
            and(
              eq(contracts.workspaceId, workspaceId),
              eq(contracts.status, 'active'),
              ne(contracts.id, contractId),
            ),
          )
          .orderBy(asc(contracts.name));
        current = [...others.map((o) => o.name), contract.name];
      } else if (!current.includes(contract.name)) {
        throw new Conflict(CONTRACT_COPY.notGranted);
      }
      const names = current.filter((n) => n !== contract.name).sort();
      if (names.length === 0) throw new Conflict(CONTRACT_COPY.keyLastContract);
      return setKeyContracts(tx, tenant, workspaceId, key, contract, names, false);
    }),
  );
}
