// SCIM 2.0 Users and Groups (T7.4, FR-13, ADR 0003, D-38, D-95, D-158, D-166). A SCIM User is an
// organisation membership (`id` is the `mem_` ID); its userName is the account's email. Groups
// map to roles in Settings > Members; a member's role is the highest mapped role among their
// groups, recomputed in the same transaction as any change. Every database access goes through
// withTenant() as the token's system actor `SCIM` (golden rule 1); changes append `member.*` to
// the primary workspace chain with summaries that name no person (D-95). Owners are never changed
// by SCIM.

import { authorize } from '@weir/auth/authz';
import {
  emailDomain,
  isId,
  type MemberId,
  members,
  newId,
  type OrgId,
  type ScimGroupId,
  schema,
  scimGroupMembers,
  scimGroups,
  scimIdentities,
  type Tx,
  type UserId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  NotFound,
  nameFromEmail,
  ORG_ROLE_LABELS,
  type OrgRole,
  SCIM_COPY,
  SCIM_GROUP_ROLES,
  type ScimGroupRole,
  scimGroupRoleSchema,
} from '@weir/schemas';
import { createLogger, span } from '@weir/telemetry';
import { and, asc, count, eq, inArray, isNotNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { revokeAccountAccess } from '../identity/account-access';
import { organisationScope } from '../members/members';
import {
  listResponse,
  parseGroupPatch,
  parseScimFilter,
  parseScimGroup,
  parseScimPage,
  parseScimUser,
  parseUserPatch,
  SCIM_SCHEMAS,
  ScimError,
  type ScimFilter,
  type ScimUserChanges,
  scimNotFound,
} from './protocol';
import { listScimTokens, type ScimActor, type ScimPrincipal, scimTenant } from './tokens';

const { users, sessions, ssoConnections, ssoDomains } = schema;
const logger = createLogger({ serviceName: 'weir-core' }).child({ component: 'scim' });

type OrgScope = Awaited<ReturnType<typeof organisationScope>>;

const SCIM_RENAME_DOMAIN =
  "userName can change only to an address on one of the organisation's verified single sign-on domains.";
const SCIM_EXISTING_ACCOUNT =
  'This person already has a Weir account. Invite them from Settings > Members, or verify their email domain under Single sign-on.';

const ROLE_RANK: Record<ScimGroupRole, number> = { admin: 4, builder: 3, approver: 2, viewer: 1 };
const roleLabel = (role: string) => ORG_ROLE_LABELS[role as OrgRole] ?? role;

/** Unique violations from a race become SCIM 409 uniqueness. */
function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = current.cause;
  }
  return false;
}

async function inScope<T>(
  principal: ScimPrincipal,
  name: string,
  body: (tx: Tx, scope: OrgScope) => Promise<T>,
): Promise<T> {
  const scope = await organisationScope(scimTenant(principal));
  return span(`scim.${name}`, { orgId: principal.orgId }, async () => {
    try {
      return await withTenant(scope.ctx, (tx) => body(tx, scope));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ScimError(
          409,
          'A resource with this name or externalId already exists.',
          'uniqueness',
        );
      }
      throw error;
    }
  });
}

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

// --- Users -----------------------------------------------------------------------------------

interface UserRow {
  memberId: MemberId;
  userId: UserId;
  role: string;
  status: string;
  name: string;
  email: string;
  createdAt: string;
  updatedAt: string;
  externalId: string | null;
  identityUserName: string | null;
  provisioned: boolean | null;
  userCreated: boolean | null;
}

const USER_COLUMNS = {
  memberId: members.id,
  userId: members.userId,
  role: members.role,
  status: members.status,
  name: users.name,
  email: users.email,
  createdAt: members.createdAt,
  updatedAt: members.updatedAt,
  externalId: scimIdentities.externalId,
  identityUserName: scimIdentities.userName,
  provisioned: scimIdentities.provisioned,
  userCreated: scimIdentities.userCreated,
};

function userFilter(filter: ScimFilter | null): SQL | undefined {
  if (!filter) return undefined;
  const { attribute, op, value } = filter;
  const text = (column: SQL, caseInsensitive: boolean) => {
    const v = caseInsensitive ? value.toLowerCase() : value;
    if (op === 'eq') return sql`${column} = ${v}`;
    return sql`${column} like ${`${escapeLike(v)}%`}`;
  };
  switch (attribute) {
    case 'username':
    case 'emails':
      return text(sql`${users.email}`, true);
    case 'externalid':
      return text(sql`${scimIdentities.externalId}`, false);
    case 'displayname':
      return text(sql`lower(${users.name})`, true);
    case 'id':
      return eq(members.id, value as MemberId);
  }
}

function usersQuery(tx: Tx, orgId: OrgId, where?: SQL) {
  return tx
    .select(USER_COLUMNS)
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .leftJoin(scimIdentities, eq(scimIdentities.memberId, members.id))
    .where(and(eq(members.orgId, orgId), where));
}

async function groupsOf(tx: Tx, memberIds: MemberId[]) {
  if (memberIds.length === 0) return new Map<MemberId, { value: string; display: string }[]>();
  const rows = await tx
    .select({
      memberId: scimGroupMembers.memberId,
      id: scimGroups.id,
      name: scimGroups.displayName,
    })
    .from(scimGroupMembers)
    .innerJoin(scimGroups, eq(scimGroups.id, scimGroupMembers.groupId))
    .where(inArray(scimGroupMembers.memberId, memberIds))
    .orderBy(asc(scimGroups.displayName));
  const map = new Map<MemberId, { value: string; display: string }[]>();
  for (const row of rows) {
    const list = map.get(row.memberId) ?? [];
    list.push({ value: row.id, display: row.name });
    map.set(row.memberId, list);
  }
  return map;
}

function splitName(name: string): { givenName?: string; familyName?: string } {
  const trimmed = name.trim();
  const space = trimmed.indexOf(' ');
  if (space === -1) return trimmed ? { givenName: trimmed } : {};
  return { givenName: trimmed.slice(0, space), familyName: trimmed.slice(space + 1).trim() };
}

function userResource(row: UserRow, groups: { value: string; display: string }[], baseUrl: string) {
  return {
    schemas: [SCIM_SCHEMAS.user],
    id: row.memberId,
    ...(row.externalId ? { externalId: row.externalId } : {}),
    userName: row.identityUserName ?? row.email,
    name: { formatted: row.name, ...splitName(row.name) },
    displayName: row.name,
    active: row.status === 'active',
    emails: [{ value: row.email, type: 'work', primary: true }],
    groups: groups.map((g) => ({ ...g, $ref: `${baseUrl}/Groups/${g.value}` })),
    meta: {
      resourceType: 'User',
      created: row.createdAt,
      lastModified: row.updatedAt,
      location: `${baseUrl}/Users/${row.memberId}`,
    },
  };
}

export type ScimUserResource = ReturnType<typeof userResource>;

async function loadUser(tx: Tx, orgId: OrgId, id: string, lock = false): Promise<UserRow> {
  if (!isId('mem', id)) throw scimNotFound('User');
  const query = usersQuery(tx, orgId, eq(members.id, id));
  const [row] = lock ? await query.for('update', { of: members }) : await query;
  if (!row) throw scimNotFound('User');
  return row;
}

async function userById(tx: Tx, orgId: OrgId, id: MemberId, baseUrl: string) {
  const row = await loadUser(tx, orgId, id);
  return userResource(row, (await groupsOf(tx, [id])).get(id) ?? [], baseUrl);
}

export interface ScimListQuery {
  filter?: string;
  startIndex?: string;
  count?: string;
  excludedAttributes?: string;
}

/** `GET /Users`. */
export async function listScimUsers(
  principal: ScimPrincipal,
  query: ScimListQuery,
  baseUrl: string,
) {
  const filter = parseScimFilter('User', query.filter);
  const page = parseScimPage(query);
  return inScope(principal, 'users.list', async (tx) => {
    const where = userFilter(filter);
    const [total] = await tx
      .select({ n: count() })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .leftJoin(scimIdentities, eq(scimIdentities.memberId, members.id))
      .where(and(eq(members.orgId, principal.orgId), where));
    const rows =
      page.count === 0
        ? []
        : await usersQuery(tx, principal.orgId, where)
            .orderBy(asc(members.createdAt), asc(members.id))
            .limit(page.count)
            .offset(page.startIndex - 1);
    const groups = await groupsOf(
      tx,
      rows.map((r) => r.memberId),
    );
    return listResponse(
      rows.map((row) => userResource(row, groups.get(row.memberId) ?? [], baseUrl)),
      Number(total?.n ?? 0),
      page,
    );
  });
}

/** `GET /Users/{id}`. */
export async function getScimUser(principal: ScimPrincipal, id: string, baseUrl: string) {
  return inScope(principal, 'users.get', (tx) =>
    userById(tx, principal.orgId, id as MemberId, baseUrl),
  );
}

async function jitRole(tx: Tx, orgId: OrgId): Promise<ScimGroupRole> {
  const [connection] = await tx
    .select({ role: ssoConnections.jitDefaultRole })
    .from(ssoConnections)
    .where(eq(ssoConnections.orgId, orgId));
  const role = connection?.role as ScimGroupRole | undefined;
  return role && role !== 'admin' && SCIM_GROUP_ROLES.includes(role) ? role : 'viewer';
}

function ledgerMember(
  tx: Tx,
  scope: OrgScope,
  type: 'member.joined' | 'member.removed' | 'member.role',
  memberId: MemberId,
  summary: string,
  payload: Record<string, unknown>,
) {
  return append(tx, scope.ctx, {
    workspaceId: scope.primaryWorkspaceId,
    type,
    actor: scope.ctx.actor,
    subject: { kind: 'member', id: memberId },
    summary,
    payload: { memberId, via: 'scim', ...payload },
  });
}

/** Ends every session of the account (deactivation and removal, ADR 0003). */
async function revokeSessions(tx: Tx, userId: UserId): Promise<void> {
  await tx.delete(sessions).where(eq(sessions.userId, userId));
}

/**
 * Whether the account belongs to any other organisation. Read with the account's own user context,
 * because member rows of other organisations are visible only to that user (RLS, D-81).
 */
async function hasOtherMemberships(scope: OrgScope, userId: UserId): Promise<boolean> {
  const rows = await withTenant({ ...scope.ctx, userId }, (tx) =>
    tx
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.userId, userId), ne(members.orgId, scope.ctx.orgId)))
      .limit(1),
  );
  return rows.length > 0;
}

/**
 * True when `email` is on one of the organisation's DNS-verified SSO domains: the only addresses
 * SCIM may move an account to or link an existing account by (D-168).
 */
async function onVerifiedDomain(tx: Tx, orgId: OrgId, email: string): Promise<boolean> {
  const domain = emailDomain(email);
  if (!domain) return false;
  const rows = await tx
    .select({ domain: ssoDomains.domain })
    .from(ssoDomains)
    .where(
      and(
        eq(ssoDomains.orgId, orgId),
        eq(ssoDomains.domain, domain),
        isNotNull(ssoDomains.verifiedAt),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

/** The account name after the change: name parts merge with the current name; else displayName. */
function fullName(changes: ScimUserChanges, current = ''): string | undefined {
  if (changes.givenName !== undefined || changes.familyName !== undefined) {
    const parts = splitName(current);
    const given = changes.givenName !== undefined ? changes.givenName : parts.givenName;
    const family = changes.familyName !== undefined ? changes.familyName : parts.familyName;
    const joined = [given, family].filter(Boolean).join(' ');
    if (joined) return joined;
  }
  return changes.displayName ?? undefined;
}

async function setActive(tx: Tx, scope: OrgScope, row: UserRow, active: boolean): Promise<void> {
  if (active && row.status !== 'active') {
    await tx.update(members).set({ status: 'active' }).where(eq(members.id, row.memberId));
    await ledgerMember(tx, scope, 'member.joined', row.memberId, 'Member reactivated by SCIM', {
      userId: row.userId,
    });
  } else if (!active && row.status === 'active') {
    await tx.update(members).set({ status: 'suspended' }).where(eq(members.id, row.memberId));
    await revokeSessions(tx, row.userId);
    await ledgerMember(tx, scope, 'member.removed', row.memberId, 'Member deactivated by SCIM', {
      userId: row.userId,
      deactivated: true,
    });
  }
}

/** Applies User changes to a loaded membership (PATCH, PUT, and a create that links). */
async function applyUserChanges(
  tx: Tx,
  scope: OrgScope,
  row: UserRow,
  changes: ScimUserChanges,
  mayRename: boolean,
): Promise<void> {
  if (row.role === 'owner') throw new ScimError(403, SCIM_COPY.ownersManaged);
  const userName = changes.userName ?? row.identityUserName ?? row.email;
  if (changes.userName && changes.userName !== row.email) {
    if (!mayRename) {
      throw new ScimError(
        400,
        'userName can change only for people SCIM created who belong to no other organisation.',
        'mutability',
      );
    }
    if (!(await onVerifiedDomain(tx, scope.ctx.orgId, changes.userName))) {
      throw new ScimError(400, SCIM_RENAME_DOMAIN, 'mutability');
    }
    // A new address: nothing set up for the old one (a password, passkeys, an authenticator,
    // sessions) may carry over to it (D-168).
    await revokeAccountAccess(tx, row.userId);
    await tx.update(users).set({ email: changes.userName }).where(eq(users.id, row.userId));
  }
  const name = fullName(changes, row.name);
  if (name && mayRename && name !== row.name) {
    await tx
      .update(users)
      .set({ name: name.slice(0, 200) })
      .where(eq(users.id, row.userId));
  }
  // The identity row: created on the first SCIM write to a membership made in Weir.
  const externalId =
    changes.externalId === undefined ? (row.externalId ?? null) : changes.externalId;
  if (row.identityUserName === null) {
    await tx.insert(scimIdentities).values({
      memberId: row.memberId,
      orgId: scope.ctx.orgId,
      userName,
      externalId,
      provisioned: false,
      userCreated: false,
    });
  } else if (userName !== row.identityUserName || externalId !== row.externalId) {
    await tx
      .update(scimIdentities)
      .set({ userName, externalId })
      .where(eq(scimIdentities.memberId, row.memberId));
  }
  if (changes.active !== undefined) await setActive(tx, scope, row, changes.active);
  // A bare change still moves lastModified.
  await tx.update(members).set({ updatedAt: sql`now()` }).where(eq(members.id, row.memberId));
}

async function mayRenameUser(scope: OrgScope, row: UserRow): Promise<boolean> {
  return row.userCreated === true && !(await hasOtherMemberships(scope, row.userId));
}

/** `POST /Users`: provisions a membership, creating the account if needed, or links one. */
export async function createScimUser(principal: ScimPrincipal, body: unknown, baseUrl: string) {
  const changes = parseScimUser(body, 'create');
  return inScope(principal, 'users.create', async (tx, scope) => {
    const orgId = principal.orgId;
    const clash = await tx
      .select({ id: scimIdentities.memberId })
      .from(scimIdentities)
      .where(
        and(
          eq(scimIdentities.orgId, orgId),
          or(
            eq(scimIdentities.userName, changes.userName),
            changes.externalId ? eq(scimIdentities.externalId, changes.externalId) : undefined,
          ),
        ),
      )
      .limit(1);
    if (clash.length > 0) {
      throw new ScimError(
        409,
        'A User with this userName or externalId already exists.',
        'uniqueness',
      );
    }
    const [account] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.email, changes.userName));
    const [existing] = account
      ? await tx
          .select({ id: members.id })
          .from(members)
          .where(and(eq(members.orgId, orgId), eq(members.userId, account.id)))
      : [];
    if (existing) {
      // A membership made in Weir (invite or sign-up): SCIM takes it over without renaming.
      const row = await loadUser(tx, orgId, existing.id, true);
      if (row.role === 'owner') {
        throw new ScimError(409, SCIM_COPY.ownersManaged, 'uniqueness');
      }
      const { userName: _ignored, ...rest } = changes;
      await applyUserChanges(tx, scope, row, rest, false);
      logger.info({ orgId, memberId: row.memberId }, 'scim linked an existing membership');
      return { linked: true, resource: await userById(tx, orgId, row.memberId, baseUrl) };
    }
    // An account that exists already but is not a member here belongs to someone else: SCIM may
    // add it only when the organisation controls its address (D-168); otherwise invite them.
    if (account && !(await onVerifiedDomain(tx, orgId, changes.userName))) {
      throw new ScimError(409, SCIM_EXISTING_ACCOUNT, 'uniqueness');
    }
    let userId = account?.id;
    const userCreated = !userId;
    if (!userId) {
      userId = newId('usr');
      await tx.insert(users).values({
        id: userId,
        name: (fullName(changes) ?? nameFromEmail(changes.userName)).slice(0, 200),
        email: changes.userName,
        emailVerified: true,
      });
    }
    const role = await jitRole(tx, orgId);
    const memberId = newId('mem');
    await tx.insert(members).values({
      id: memberId,
      orgId,
      userId,
      role,
      status: changes.active === false ? 'suspended' : 'active',
    });
    await tx.insert(scimIdentities).values({
      memberId,
      orgId,
      userName: changes.userName,
      externalId: changes.externalId ?? null,
      provisioned: true,
      userCreated,
    });
    await ledgerMember(
      tx,
      scope,
      'member.joined',
      memberId,
      `Member provisioned by SCIM as ${roleLabel(role)}`,
      {
        userId,
        role,
        active: changes.active !== false,
      },
    );
    logger.info({ orgId, memberId, userCreated }, 'scim provisioned a member');
    return { linked: false, resource: await userById(tx, orgId, memberId, baseUrl) };
  });
}

async function updateUser(
  principal: ScimPrincipal,
  id: string,
  baseUrl: string,
  name: string,
  changesFor: () => ScimUserChanges,
) {
  const changes = changesFor();
  // Checked before the transaction: reads the account's other memberships with its own context.
  const preview = await inScope(principal, `${name}.load`, (tx) =>
    loadUser(tx, principal.orgId, id),
  );
  const scope = await organisationScope(scimTenant(principal));
  const mayRename = await mayRenameUser(scope, preview);
  return inScope(principal, name, async (tx, s) => {
    const row = await loadUser(tx, principal.orgId, id, true);
    await applyUserChanges(tx, s, row, changes, mayRename && row.userId === preview.userId);
    return userById(tx, principal.orgId, row.memberId, baseUrl);
  });
}

/** `PATCH /Users/{id}` (Entra and Okta operations, ADR 0003). */
export async function patchScimUser(
  principal: ScimPrincipal,
  id: string,
  body: unknown,
  baseUrl: string,
) {
  return updateUser(principal, id, baseUrl, 'users.patch', () => parseUserPatch(body));
}

/** `PUT /Users/{id}`. */
export async function replaceScimUser(
  principal: ScimPrincipal,
  id: string,
  body: unknown,
  baseUrl: string,
) {
  return updateUser(principal, id, baseUrl, 'users.put', () => parseScimUser(body, 'replace'));
}

/**
 * `DELETE /Users/{id}`: deprovisioning removes the membership (with its SCIM identity and group
 * memberships) and ends the account's sessions. The account itself stays (D-166).
 */
export async function deleteScimUser(principal: ScimPrincipal, id: string): Promise<void> {
  await inScope(principal, 'users.delete', async (tx, scope) => {
    const row = await loadUser(tx, principal.orgId, id, true);
    if (row.role === 'owner') throw new ScimError(403, SCIM_COPY.ownersManaged);
    await tx.delete(members).where(eq(members.id, row.memberId));
    await revokeSessions(tx, row.userId);
    await ledgerMember(tx, scope, 'member.removed', row.memberId, 'Member removed by SCIM', {
      userId: row.userId,
      role: row.role,
    });
  });
  logger.info({ orgId: principal.orgId, memberId: id }, 'scim removed a member');
}

// --- Roles from groups -----------------------------------------------------------------------

/**
 * Recomputes the role of each member from their groups' mappings: the highest mapped role; with
 * none, the JIT default for memberships SCIM created, otherwise unchanged. Owners are never
 * changed. Writes `member.role` for each change.
 */
async function recomputeRoles(
  tx: Tx,
  scope: OrgScope,
  memberIds: Iterable<MemberId>,
): Promise<void> {
  const ids = [...new Set(memberIds)];
  if (ids.length === 0) return;
  const rows = await tx
    .select({
      id: members.id,
      userId: members.userId,
      role: members.role,
      provisioned: scimIdentities.provisioned,
    })
    .from(members)
    .leftJoin(scimIdentities, eq(scimIdentities.memberId, members.id))
    .where(
      and(eq(members.orgId, scope.ctx.orgId), inArray(members.id, ids), ne(members.role, 'owner')),
    )
    .orderBy(asc(members.id))
    .for('update', { of: members });
  if (rows.length === 0) return;
  const mapped = await tx
    .select({ memberId: scimGroupMembers.memberId, role: scimGroups.role })
    .from(scimGroupMembers)
    .innerJoin(scimGroups, eq(scimGroups.id, scimGroupMembers.groupId))
    .where(and(inArray(scimGroupMembers.memberId, ids), isNotNull(scimGroups.role)));
  const best = new Map<MemberId, ScimGroupRole>();
  for (const { memberId, role } of mapped) {
    const candidate = role as ScimGroupRole;
    const current = best.get(memberId);
    if (!current || ROLE_RANK[candidate] > ROLE_RANK[current]) best.set(memberId, candidate);
  }
  let fallback: ScimGroupRole | null = null;
  for (const row of rows) {
    let target: string | undefined = best.get(row.id);
    if (!target && row.provisioned) {
      fallback ??= await jitRole(tx, scope.ctx.orgId);
      target = fallback;
    }
    if (!target || target === row.role) continue;
    await tx.update(members).set({ role: target }).where(eq(members.id, row.id));
    await ledgerMember(
      tx,
      scope,
      'member.role',
      row.id,
      `Role changed to ${roleLabel(target)} by SCIM group mapping`,
      { userId: row.userId, before: row.role, after: target },
    );
  }
}

// --- Groups ----------------------------------------------------------------------------------

interface GroupRow {
  id: ScimGroupId;
  displayName: string;
  externalId: string | null;
  role: string | null;
  createdAt: string;
  updatedAt: string;
}

const GROUP_COLUMNS = {
  id: scimGroups.id,
  displayName: scimGroups.displayName,
  externalId: scimGroups.externalId,
  role: scimGroups.role,
  createdAt: scimGroups.createdAt,
  updatedAt: scimGroups.updatedAt,
};

function groupFilter(filter: ScimFilter | null): SQL | undefined {
  if (!filter) return undefined;
  const { attribute, op, value } = filter;
  if (attribute === 'id') return eq(scimGroups.id, value as ScimGroupId);
  const column =
    attribute === 'displayname'
      ? sql`lower(${scimGroups.displayName})`
      : sql`${scimGroups.externalId}`;
  const v = attribute === 'displayname' ? value.toLowerCase() : value;
  return op === 'eq' ? sql`${column} = ${v}` : sql`${column} like ${`${escapeLike(v)}%`}`;
}

async function membersOfGroups(tx: Tx, groupIds: ScimGroupId[]) {
  const map = new Map<ScimGroupId, { value: string; display: string }[]>();
  if (groupIds.length === 0) return map;
  const rows = await tx
    .select({
      groupId: scimGroupMembers.groupId,
      memberId: scimGroupMembers.memberId,
      name: users.name,
    })
    .from(scimGroupMembers)
    .innerJoin(members, eq(members.id, scimGroupMembers.memberId))
    .innerJoin(users, eq(users.id, members.userId))
    .where(inArray(scimGroupMembers.groupId, groupIds))
    .orderBy(asc(scimGroupMembers.memberId));
  for (const row of rows) {
    const list = map.get(row.groupId) ?? [];
    list.push({ value: row.memberId, display: row.name });
    map.set(row.groupId, list);
  }
  return map;
}

function groupResource(
  row: GroupRow,
  groupMembers: { value: string; display: string }[] | null,
  baseUrl: string,
) {
  return {
    schemas: [SCIM_SCHEMAS.group],
    id: row.id,
    ...(row.externalId ? { externalId: row.externalId } : {}),
    displayName: row.displayName,
    ...(groupMembers
      ? { members: groupMembers.map((m) => ({ ...m, $ref: `${baseUrl}/Users/${m.value}` })) }
      : {}),
    meta: {
      resourceType: 'Group',
      created: row.createdAt,
      lastModified: row.updatedAt,
      location: `${baseUrl}/Groups/${row.id}`,
    },
  };
}

const excludesMembers = (excluded: string | undefined) =>
  (excluded ?? '').split(',').some((attribute) => attribute.trim().toLowerCase() === 'members');

async function loadGroup(tx: Tx, orgId: OrgId, id: string, lock = false): Promise<GroupRow> {
  if (!isId('grp', id)) throw scimNotFound('Group');
  const query = tx
    .select(GROUP_COLUMNS)
    .from(scimGroups)
    .where(and(eq(scimGroups.orgId, orgId), eq(scimGroups.id, id)));
  const [row] = lock ? await query.for('update') : await query;
  if (!row) throw scimNotFound('Group');
  return row;
}

async function groupById(
  tx: Tx,
  orgId: OrgId,
  id: ScimGroupId,
  baseUrl: string,
  withMembers = true,
) {
  const row = await loadGroup(tx, orgId, id);
  const list = withMembers ? ((await membersOfGroups(tx, [id])).get(id) ?? []) : null;
  return groupResource(row, list, baseUrl);
}

/** `GET /Groups`, honouring `excludedAttributes=members`. */
export async function listScimGroups(
  principal: ScimPrincipal,
  query: ScimListQuery,
  baseUrl: string,
) {
  const filter = parseScimFilter('Group', query.filter);
  const page = parseScimPage(query);
  const withMembers = !excludesMembers(query.excludedAttributes);
  return inScope(principal, 'groups.list', async (tx) => {
    const where = and(eq(scimGroups.orgId, principal.orgId), groupFilter(filter));
    const [total] = await tx.select({ n: count() }).from(scimGroups).where(where);
    const rows =
      page.count === 0
        ? []
        : await tx
            .select(GROUP_COLUMNS)
            .from(scimGroups)
            .where(where)
            .orderBy(asc(scimGroups.createdAt), asc(scimGroups.id))
            .limit(page.count)
            .offset(page.startIndex - 1);
    const membership = withMembers
      ? await membersOfGroups(
          tx,
          rows.map((r) => r.id),
        )
      : null;
    return listResponse(
      rows.map((row) =>
        groupResource(row, membership ? (membership.get(row.id) ?? []) : null, baseUrl),
      ),
      Number(total?.n ?? 0),
      page,
    );
  });
}

/** `GET /Groups/{id}`. */
export async function getScimGroup(
  principal: ScimPrincipal,
  id: string,
  query: Pick<ScimListQuery, 'excludedAttributes'>,
  baseUrl: string,
) {
  return inScope(principal, 'groups.get', (tx) =>
    groupById(
      tx,
      principal.orgId,
      id as ScimGroupId,
      baseUrl,
      !excludesMembers(query.excludedAttributes),
    ),
  );
}

/** Member IDs of this organisation among `ids`; unknown IDs are dropped (and counted in logs). */
async function knownMembers(tx: Tx, orgId: OrgId, ids: string[]): Promise<MemberId[]> {
  const candidates = [...new Set(ids)].filter((id): id is MemberId => isId('mem', id));
  if (candidates.length === 0) return [];
  const rows = await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.orgId, orgId), inArray(members.id, candidates)));
  if (rows.length < ids.length) {
    logger.warn({ orgId, dropped: ids.length - rows.length }, 'scim group named unknown members');
  }
  return rows.map((row) => row.id);
}

async function addToGroup(tx: Tx, orgId: OrgId, groupId: ScimGroupId, ids: MemberId[]) {
  if (ids.length === 0) return;
  await tx
    .insert(scimGroupMembers)
    .values(ids.map((memberId) => ({ groupId, memberId, orgId })))
    .onConflictDoNothing();
}

async function removeFromGroup(tx: Tx, groupId: ScimGroupId, ids: string[]) {
  const valid = ids.filter((id): id is MemberId => isId('mem', id));
  if (valid.length === 0) return;
  await tx
    .delete(scimGroupMembers)
    .where(and(eq(scimGroupMembers.groupId, groupId), inArray(scimGroupMembers.memberId, valid)));
}

async function currentMembers(tx: Tx, groupId: ScimGroupId): Promise<MemberId[]> {
  const rows = await tx
    .select({ id: scimGroupMembers.memberId })
    .from(scimGroupMembers)
    .where(eq(scimGroupMembers.groupId, groupId));
  return rows.map((row) => row.id);
}

/** Replaces the group's member list; returns everyone whose groups changed. */
async function setGroupMembers(
  tx: Tx,
  orgId: OrgId,
  groupId: ScimGroupId,
  wanted: MemberId[],
): Promise<MemberId[]> {
  const before = await currentMembers(tx, groupId);
  const keep = new Set(wanted);
  const leaving = before.filter((id) => !keep.has(id));
  const joining = wanted.filter((id) => !before.includes(id));
  await removeFromGroup(tx, groupId, leaving);
  await addToGroup(tx, orgId, groupId, joining);
  return [...leaving, ...joining];
}

async function assertGroupNameFree(
  tx: Tx,
  orgId: OrgId,
  displayName: string | undefined,
  externalId: string | null | undefined,
  except?: ScimGroupId,
) {
  const conditions = [
    displayName ? sql`lower(${scimGroups.displayName}) = ${displayName.toLowerCase()}` : undefined,
    externalId ? eq(scimGroups.externalId, externalId) : undefined,
  ].filter(Boolean) as SQL[];
  if (conditions.length === 0) return;
  const rows = await tx
    .select({ id: scimGroups.id })
    .from(scimGroups)
    .where(
      and(
        eq(scimGroups.orgId, orgId),
        or(...conditions),
        except ? ne(scimGroups.id, except) : undefined,
      ),
    )
    .limit(1);
  if (rows.length > 0) {
    throw new ScimError(
      409,
      'A Group with this displayName or externalId already exists.',
      'uniqueness',
    );
  }
}

/** `POST /Groups`. */
export async function createScimGroup(principal: ScimPrincipal, body: unknown, baseUrl: string) {
  const input = parseScimGroup(body);
  return inScope(principal, 'groups.create', async (tx, scope) => {
    const orgId = principal.orgId;
    await assertGroupNameFree(tx, orgId, input.displayName, input.externalId);
    const id = newId('grp');
    await tx.insert(scimGroups).values({
      id,
      orgId,
      displayName: input.displayName,
      externalId: input.externalId,
    });
    const joined = await knownMembers(tx, orgId, input.members);
    await addToGroup(tx, orgId, id, joined);
    await recomputeRoles(tx, scope, joined);
    return groupById(tx, orgId, id, baseUrl);
  });
}

/** `PUT /Groups/{id}`: name, externalId and the whole member list. The role mapping stays. */
export async function replaceScimGroup(
  principal: ScimPrincipal,
  id: string,
  body: unknown,
  baseUrl: string,
) {
  const input = parseScimGroup(body);
  return inScope(principal, 'groups.put', async (tx, scope) => {
    const orgId = principal.orgId;
    const group = await loadGroup(tx, orgId, id, true);
    await assertGroupNameFree(tx, orgId, input.displayName, input.externalId, group.id);
    await tx
      .update(scimGroups)
      .set({ displayName: input.displayName, externalId: input.externalId })
      .where(eq(scimGroups.id, group.id));
    const changed = await setGroupMembers(
      tx,
      orgId,
      group.id,
      await knownMembers(tx, orgId, input.members),
    );
    await recomputeRoles(tx, scope, changed);
    return groupById(tx, orgId, group.id, baseUrl);
  });
}

/** `PATCH /Groups/{id}`: members add, remove (by value or filter) and replace; name changes. */
export async function patchScimGroup(
  principal: ScimPrincipal,
  id: string,
  body: unknown,
  baseUrl: string,
) {
  const changes = parseGroupPatch(body);
  return inScope(principal, 'groups.patch', async (tx, scope) => {
    const orgId = principal.orgId;
    const group = await loadGroup(tx, orgId, id, true);
    if (changes.displayName !== undefined || changes.externalId !== undefined) {
      await assertGroupNameFree(tx, orgId, changes.displayName, changes.externalId, group.id);
      await tx
        .update(scimGroups)
        .set({
          ...(changes.displayName !== undefined ? { displayName: changes.displayName } : {}),
          ...(changes.externalId !== undefined ? { externalId: changes.externalId } : {}),
        })
        .where(eq(scimGroups.id, group.id));
    } else {
      await tx.update(scimGroups).set({ updatedAt: sql`now()` }).where(eq(scimGroups.id, group.id));
    }
    const affected: MemberId[] = [];
    if (changes.removeAllMembers) {
      affected.push(...(await setGroupMembers(tx, orgId, group.id, [])));
    }
    if (changes.setMembers) {
      const wanted = await knownMembers(tx, orgId, changes.setMembers);
      affected.push(...(await setGroupMembers(tx, orgId, group.id, wanted)));
    }
    if (changes.removeMembers.length > 0) {
      await removeFromGroup(tx, group.id, changes.removeMembers);
      affected.push(...changes.removeMembers.filter((m): m is MemberId => isId('mem', m)));
    }
    if (changes.addMembers.length > 0) {
      const joining = await knownMembers(tx, orgId, changes.addMembers);
      await addToGroup(tx, orgId, group.id, joining);
      affected.push(...joining);
    }
    await recomputeRoles(tx, scope, affected);
    // Entra and Okta accept 200 with the resource or 204; the resource is more useful.
    return groupById(tx, orgId, group.id, baseUrl);
  });
}

/** `DELETE /Groups/{id}`: its members' roles are recomputed without it. */
export async function deleteScimGroup(principal: ScimPrincipal, id: string): Promise<void> {
  await inScope(principal, 'groups.delete', async (tx, scope) => {
    const group = await loadGroup(tx, principal.orgId, id, true);
    const former = await currentMembers(tx, group.id);
    await tx.delete(scimGroups).where(eq(scimGroups.id, group.id));
    await recomputeRoles(tx, scope, former);
  });
}

// --- Settings > Members: Provisioning (SCIM) ---------------------------------------------------

export interface ScimGroupView {
  id: ScimGroupId;
  displayName: string;
  memberCount: number;
  role: ScimGroupRole | null;
}

export interface ScimSettings {
  tokens: Awaited<ReturnType<typeof listScimTokens>>;
  groups: ScimGroupView[];
  /** Members SCIM manages (with a SCIM identity). */
  provisionedCount: number;
  /** The role SCIM gives a member with no mapped group (D-38). */
  defaultRole: ScimGroupRole;
}

/** The Provisioning card. `scim:manage` only. */
export async function getScimSettings(actor: ScimActor): Promise<ScimSettings> {
  authorize(actor, 'scim:manage');
  const tokens = await listScimTokens(actor.tenant);
  return withTenant(actor.tenant, async (tx) => {
    const groups = await tx
      .select({
        id: scimGroups.id,
        displayName: scimGroups.displayName,
        role: scimGroups.role,
        memberCount: sql<number>`(select count(*) from ${scimGroupMembers} where ${scimGroupMembers.groupId} = ${scimGroups.id})`,
      })
      .from(scimGroups)
      .where(eq(scimGroups.orgId, actor.tenant.orgId))
      .orderBy(sql`lower(${scimGroups.displayName})`);
    const [provisioned] = await tx
      .select({ n: count() })
      .from(scimIdentities)
      .where(eq(scimIdentities.orgId, actor.tenant.orgId));
    return {
      tokens,
      groups: groups.map((g) => ({
        id: g.id,
        displayName: g.displayName,
        memberCount: Number(g.memberCount),
        role: (g.role as ScimGroupRole | null) ?? null,
      })),
      provisionedCount: Number(provisioned?.n ?? 0),
      defaultRole: await jitRole(tx, actor.tenant.orgId),
    };
  });
}

/** Maps a group to a role (or removes the mapping) and recomputes its members' roles. */
export async function setScimGroupRole(
  actor: ScimActor,
  input: unknown,
): Promise<{ changedMembers: number }> {
  authorize(actor, 'scim:manage');
  const { groupId, role } = parseInput(scimGroupRoleSchema, input, 'Choose a role.');
  const scope = await organisationScope(actor.tenant);
  return span('scim.group.map', { orgId: actor.tenant.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const [group] = await tx
        .select({ id: scimGroups.id, role: scimGroups.role })
        .from(scimGroups)
        .where(
          and(eq(scimGroups.orgId, actor.tenant.orgId), eq(scimGroups.id, groupId as ScimGroupId)),
        )
        .for('update');
      if (!group) throw new NotFound(SCIM_COPY.groupNotFound);
      if (group.role === role) return { changedMembers: 0 };
      await tx.update(scimGroups).set({ role }).where(eq(scimGroups.id, group.id));
      await append(tx, scope.ctx, {
        workspaceId: scope.primaryWorkspaceId,
        type: 'sso.updated',
        actor: actor.tenant.actor,
        subject: { kind: 'scim_group', id: group.id },
        summary: role ? `SCIM group mapped to ${roleLabel(role)}` : 'SCIM group mapping removed',
        payload: { groupId: group.id, before: group.role, after: role },
      });
      const affected = await currentMembers(tx, group.id);
      const before = await tx
        .select({ id: members.id, role: members.role })
        .from(members)
        .where(inArray(members.id, affected.length ? affected : ['mem_none' as MemberId]));
      await recomputeRoles(tx, scope, affected);
      const after = await tx
        .select({ id: members.id, role: members.role })
        .from(members)
        .where(inArray(members.id, affected.length ? affected : ['mem_none' as MemberId]));
      const was = new Map(before.map((r) => [r.id, r.role]));
      return { changedMembers: after.filter((r) => was.get(r.id) !== r.role).length };
    }),
  );
}
