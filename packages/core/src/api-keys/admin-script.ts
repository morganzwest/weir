// Operator and test tool behind `pnpm --filter @weir/core key:create` (D-86): creates an API key
// as an existing owner or admin without the console, for scripted set-up, demos and the E2E specs.
// People create keys in Developers > API keys (T7.6). The script acts as that member, so the
// SPEC §2.1 permission check and the ledger entry are the same as in the console.

import { parseArgs } from 'node:util';
import {
  members,
  newId,
  type OrgId,
  organisations,
  schema,
  type TenantCtx,
  type UserId,
  type WorkspaceId,
  withTenant,
  withUser,
  workspaces,
} from '@weir/db';
import type { ApiKeyExpiryDays, CreateApiKeyInput } from '@weir/schemas';
import { and, asc, eq } from 'drizzle-orm';
import { type CreatedApiKey, createApiKey } from './manage';

export const CREATE_KEY_USAGE = `Usage: pnpm --filter @weir/core key:create -- --email <member email> --name <key name> [options]

Creates an API key as an owner or admin and prints the secret once.

Options:
  --email <email>        Email of an active owner or admin (required)
  --name <name>          What the key is for, 3 to 100 characters (required)
  --org <slug>           Organisation slug (required when the member belongs to several)
  --workspace <id|name>  Workspace ID or exact name (default: the primary workspace)
  --scopes <list>        Comma-separated scopes (default: events:write)
  --expires <days>       30, 90, 365 or never (default: 90)
  --help                 Show this help`;

export interface CreateKeyArgs {
  email: string;
  orgSlug: string | undefined;
  workspace: string | undefined;
  input: CreateApiKeyInput;
}

export type ParsedCreateKeyArgs =
  | { ok: true; args: CreateKeyArgs }
  | { ok: false; message: string; help: boolean };

const EXPIRY: Readonly<Record<string, ApiKeyExpiryDays>> = {
  '30': 30,
  '90': 90,
  '365': 365,
  never: null,
};

/** Parses the command line. Scope and name rules are checked later by createApiKey(). */
export function parseCreateKeyArgs(argv: readonly string[]): ParsedCreateKeyArgs {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv.filter((arg) => arg !== '--'),
      options: {
        email: { type: 'string' },
        name: { type: 'string' },
        org: { type: 'string' },
        workspace: { type: 'string' },
        scopes: { type: 'string', default: 'events:write' },
        expires: { type: 'string', default: '90' },
        help: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
      help: false,
    };
  }
  if (values.help === true) return { ok: false, message: CREATE_KEY_USAGE, help: true };
  const email = typeof values.email === 'string' ? values.email.trim().toLowerCase() : '';
  const name = typeof values.name === 'string' ? values.name : '';
  if (!email || !name) {
    return {
      ok: false,
      message: `--email and --name are required.\n\n${CREATE_KEY_USAGE}`,
      help: false,
    };
  }
  const expires = String(values.expires);
  if (!(expires in EXPIRY)) {
    return { ok: false, message: '--expires must be 30, 90, 365 or never.', help: false };
  }
  const scopes = String(values.scopes)
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean);
  return {
    ok: true,
    args: {
      email,
      orgSlug: typeof values.org === 'string' ? values.org : undefined,
      workspace: typeof values.workspace === 'string' ? values.workspace : undefined,
      input: {
        name,
        scopes: scopes as CreateApiKeyInput['scopes'],
        expiresInDays: EXPIRY[expires] ?? null,
      },
    },
  };
}

/** A problem the operator can fix; the script prints the message without a stack trace. */
export class CreateKeyScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CreateKeyScriptError';
  }
}

export interface CreateKeyScriptResult extends CreatedApiKey {
  orgSlug: string;
  workspaceName: string;
}

const SCRIPT_ACTOR = { kind: 'system', id: 'key-create-script', label: 'Admin key script' };

/** users has no RLS (D-81); a fresh organisation ID makes every tenant table read empty. */
async function findUser(email: string): Promise<{ id: UserId; name: string }> {
  const probe: TenantCtx = { orgId: newId('org'), workspaceIds: [], actor: SCRIPT_ACTOR };
  const [user] = await withTenant(probe, (tx) =>
    tx
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.email, email))
      .limit(1),
  );
  if (!user) throw new CreateKeyScriptError('No user has that email address.');
  return user;
}

export async function runCreateKeyScript(
  args: CreateKeyArgs,
  deps: { now?: () => Date } = {},
): Promise<CreateKeyScriptResult> {
  const user = await findUser(args.email);
  const actor = { kind: 'user', id: user.id, label: user.name };

  const memberships = await withUser({ userId: user.id, actor }, (tx) =>
    tx
      .select({
        role: members.role,
        orgId: organisations.id,
        slug: organisations.slug,
        primaryWorkspaceId: organisations.primaryWorkspaceId,
      })
      .from(members)
      .innerJoin(organisations, eq(organisations.id, members.orgId))
      .where(and(eq(members.userId, user.id), eq(members.status, 'active')))
      .orderBy(asc(members.createdAt)),
  );
  const candidates = args.orgSlug
    ? memberships.filter((m) => m.slug === args.orgSlug)
    : memberships;
  const [membership, ...others] = candidates;
  if (!membership) {
    throw new CreateKeyScriptError(
      args.orgSlug
        ? 'That user is not an active member of that organisation.'
        : 'That user is not an active member of any organisation.',
    );
  }
  if (others.length > 0) {
    throw new CreateKeyScriptError(
      `That user belongs to several organisations. Pass --org with one of: ${candidates.map((m) => m.slug).join(', ')}.`,
    );
  }

  const orgId = membership.orgId as OrgId;
  const orgTenant: TenantCtx = { orgId, workspaceIds: [], userId: user.id, actor };
  const all = await withTenant(orgTenant, (tx) =>
    tx
      .select({ id: workspaces.id, name: workspaces.name })
      .from(workspaces)
      .where(eq(workspaces.orgId, orgId))
      .orderBy(asc(workspaces.createdAt)),
  );
  const wanted = args.workspace ?? membership.primaryWorkspaceId ?? all[0]?.id;
  const matches = all.filter((w) => w.id === wanted || w.name === wanted);
  if (matches.length !== 1 || !matches[0]) {
    throw new CreateKeyScriptError(
      matches.length > 1
        ? 'Several workspaces have that name. Pass the workspace ID instead.'
        : 'No workspace of that organisation matches --workspace.',
    );
  }
  const workspace = matches[0];
  const workspaceId = workspace.id as WorkspaceId;

  const created = await createApiKey(
    {
      tenant: { orgId, workspaceIds: [workspaceId], userId: user.id, actor },
      role: membership.role,
    },
    workspaceId,
    args.input,
    deps.now ? { now: deps.now } : {},
  );
  return { ...created, orgSlug: membership.slug, workspaceName: workspace.name };
}
