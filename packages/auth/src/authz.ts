// Organisation roles and the SPEC §2.1 permission matrix, as Better Auth access-control roles.
// Pure: no database access. Exported as `@weir/auth/authz` so @weir/core may use it (D-45).

import { Forbidden, ORG_ROLES, type OrgRole } from '@weir/schemas';
import { createAccessControl } from 'better-auth/plugins/access';
import { defaultStatements } from 'better-auth/plugins/organization/access';

/**
 * Weir resources and actions (SPEC §2.1), plus Better Auth's organization plugin statements so
 * the plugin's own member and invitation checks use the same roles.
 */
export const statements = {
  ...defaultStatements,
  events: ['read', 'send'],
  runs: ['read', 'operate'],
  ledger: ['read'],
  agents: ['write'],
  contracts: ['write', 'publish'],
  flows: ['write', 'publish'],
  knowledge: ['write'],
  approvals: ['decide'],
  policies: ['write'],
  retention: ['write'],
  dsar: ['export', 'redact'],
  members: ['manage'],
  sso: ['manage'],
  scim: ['manage'],
  providers: ['manage'],
  api_keys: ['manage'],
  // D-159: workspaces (create, rename, archive), organisation settings and the full export.
  workspaces: ['manage'],
  org: ['delete', 'plan', 'update', 'export'],
} as const;

type Statements = typeof statements;
type Resource = keyof Statements;

/** `resource:action`, for example `flows:publish` (CONVENTIONS §8). */
export type Permission = {
  [R in Resource]: `${R & string}:${Statements[R][number]}`;
}[Resource];

export const ac = createAccessControl(statements);

const read = { events: ['read'], runs: ['read'], ledger: ['read'] } as const;
const build = {
  events: ['read', 'send'],
  runs: ['read', 'operate'],
  ledger: ['read'],
  agents: ['write'],
  contracts: ['write', 'publish'],
  flows: ['write', 'publish'],
  knowledge: ['write'],
} as const;
const administer = {
  ...build,
  approvals: ['decide'],
  policies: ['write'],
  retention: ['write'],
  dsar: ['export', 'redact'],
  members: ['manage'],
  sso: ['manage'],
  scim: ['manage'],
  providers: ['manage'],
  api_keys: ['manage'],
  workspaces: ['manage'],
  org: ['update'],
  organization: ['update'],
  member: ['create', 'update', 'delete'],
  invitation: ['create', 'cancel'],
  team: ['create', 'update', 'delete'],
  ac: ['create', 'read', 'update', 'delete'],
} as const;

/** One Better Auth role per SPEC §2 role (lower-case names, as stored in `members.role`). */
export const roles = {
  owner: ac.newRole({
    ...administer,
    organization: ['update', 'delete'],
    org: ['delete', 'plan', 'update', 'export'],
  }),
  admin: ac.newRole(administer),
  builder: ac.newRole(build),
  approver: ac.newRole({ ...read, approvals: ['decide'] }),
  viewer: ac.newRole(read),
} satisfies Record<OrgRole, ReturnType<typeof ac.newRole>>;

/** Every permission, in matrix order. */
export const PERMISSIONS: readonly Permission[] = Object.entries(statements)
  .filter(([resource]) => !(resource in defaultStatements))
  .flatMap(([resource, actions]) =>
    (actions as readonly string[]).map((action) => `${resource}:${action}` as Permission),
  );

const PERMISSION_SET: ReadonlySet<string> = new Set(PERMISSIONS);
const ROLE_SET: ReadonlySet<string> = new Set(ORG_ROLES);

/**
 * True if `role` grants `permission` (SPEC §2.1). Unknown roles and permissions outside the matrix
 * grant nothing: authorisation fails closed.
 */
export function roleCan(role: string, permission: Permission): boolean {
  if (!ROLE_SET.has(role) || !PERMISSION_SET.has(permission)) return false;
  const [resource, action] = permission.split(':') as [Resource, string];
  const result = roles[role as OrgRole].authorize({ [resource]: [action] } as never);
  return result.success;
}

/**
 * Who is asking. The web tenant context and, later, API principals satisfy it structurally. The
 * role must come from the member row read for this request, never from the client.
 */
export interface AuthzContext {
  readonly role: string;
}

/** Shown to the user when an action is refused (CONVENTIONS §5, §10.3). Names no role or person. */
export const FORBIDDEN_DETAIL =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

/** True if `ctx` may do `permission`. For hiding or disabling controls; services call authorize(). */
export function can(ctx: AuthzContext, permission: Permission): boolean {
  return roleCan(ctx.role, permission);
}

/**
 * Throws `Forbidden` (403) unless `ctx` may do `permission` (SPEC §2.1, CONVENTIONS §8). Call it in
 * the service, before any write, not only in the route or page.
 */
export function authorize(ctx: AuthzContext, permission: Permission): void {
  if (!can(ctx, permission)) throw new Forbidden(FORBIDDEN_DETAIL);
}

/** Every permission `role` holds, in matrix order. Empty for an unknown role. */
export function permissionsOf(role: string): Permission[] {
  return PERMISSIONS.filter((permission) => roleCan(role, permission));
}
