// Tenant isolation, apps/console server actions (T8.2, SPEC §12.2, SEC-01, SEC-02, D-177).
//
// Every module in src/actions is imported and every exported action is found at run time, so an
// action added later is covered (or fails this suite until it is classified). The session is A's
// owner (only `getSession` is replaced; tenant resolution, authorisation and the services are
// real, against a Testcontainers Postgres with two seeded tenants). Each workspace action is
// called:
//
//   - under B's organisation and workspace in the URL, and under A's organisation with B's
//     workspace: the console must answer 404 (notFound) before anything runs;
//   - under A's own URL with B's IDs in its arguments and inputs: it must refuse (not found,
//     forbidden or invalid), and no result may carry an ID of B's it was not given.
//
// B's rows are fingerprinted before and after: nothing of B's may change.

import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { closeDatabase } from '@weir/core';
import {
  type IsolationTenants,
  leakedIds,
  seedIsolationTenants,
  tenantDigest,
} from '@weir/core/test/isolation-fixture';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ current: null as unknown }));

vi.mock('../server/session', () => ({
  getSession: async () => session.current,
  getSessionAfterAction: async () => session.current,
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' });
  },
  redirect: (url: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${url}`), { digest: 'NEXT_REDIRECT' });
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: () => undefined,
    getAll: () => [],
    set: () => {},
    toString: () => '',
  }),
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

type AnyFn = (...args: unknown[]) => unknown;

const ACTIONS_DIR = fileURLToPath(new URL('.', import.meta.url));
const dbPackage = fileURLToPath(new URL('../../../../packages/db/', import.meta.url));

/** packages/db's migrate script, run from that package so its tsx resolves. */
async function migrate(ownerUrl: string): Promise<void> {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'], {
    cwd: dbPackage,
    env: { ...process.env, DATABASE_OWNER_URL: ownerUrl },
  });
}

/**
 * Actions that are not under /[org]/[ws]: they act for the signed-in person (sign-in, two-factor,
 * passkeys) or before any membership exists (sign-up, invitations by link secret, SSO by email
 * domain). The tenant they touch is the person's own, resolved from the session or a secret.
 */
const PERSON_SCOPED: Record<string, string> = {
  resendVerificationAction: 'auth: the person’s own email',
  signInAction: 'auth',
  signOutAction: 'auth',
  forgotPasswordAction: 'auth',
  resetPasswordAction: 'auth: reset token',
  acceptInvitationNewAction: 'invitation link secret',
  acceptInvitationAction: 'invitation link secret',
  passkeyRegistrationOptionsAction: 'the person’s own passkeys',
  verifyPasskeyRegistrationAction: 'the person’s own passkeys',
  passkeySignInOptionsAction: 'sign-in',
  verifyPasskeySignInAction: 'sign-in',
  removePasskeyAction: 'the person’s own passkeys',
  setUpInstallAction: 'creates the first organisation, with the set-up token',
  startSsoAction: 'sign-in by email domain',
  verifyTwoFactorAction: 'sign-in',
  startTwoFactorSetupAction: 'the person’s own factors',
  confirmTwoFactorSetupAction: 'the person’s own factors',
  regenerateRecoveryCodesAction: 'the person’s own factors',
  turnOffTwoFactorAction: 'the person’s own factors',
  // The MCP OAuth consent screen (D-265): the person chooses among their own memberships.
  approveMcpClientAction: 'the person’s own membership, MCP OAuth consent',
  revokeCliSessionAction:
    'the person’s own Weir CLI sessions, or any in an organisation they administer (D-345)',
  denyMcpClientAction: 'MCP OAuth consent',
};

/** Workspace actions whose tenant is in their first argument rather than a `params` object. */
const TENANT_IN_INPUT: Record<string, (org: string, ws: string) => unknown[]> = {
  testMcpHandshake: (org, ws) => [{ org, ws, apiKey: '' }],
};

/** Parameter names of a compiled function (types are gone). */
function parameterNames(fn: AnyFn): string[] {
  const source = fn.toString();
  const start = source.indexOf('(');
  const names: string[] = [];
  let depth = 0;
  let current = '';
  for (let i = start; i < source.length; i += 1) {
    const c = source.charAt(i);
    if ('([{'.includes(c)) {
      depth += 1;
      if (depth === 1) continue;
    }
    if (')]}'.includes(c)) {
      depth -= 1;
      if (depth === 0) {
        names.push(current);
        break;
      }
    }
    if (c === ',' && depth === 1) {
      names.push(current);
      current = '';
      continue;
    }
    current += c;
  }
  return names.map((p) => p.trim().split('=')[0]?.trim() ?? '').filter(Boolean);
}

let pg: TestPostgres;
let t: IsolationTenants;
let actions: [string, AnyFn][];

const one = (prefix: string) =>
  t.foreign.byPrefix(prefix)[0] ?? `${prefix}_00000000000000000000000000`;

/** B's ID for a positional ID parameter of an action. */
function idArgument(action: string, name: string): string | undefined {
  const byName: Record<string, string> = {
    agentId: 'ag',
    keyId: 'key',
    contractId: 'ctr',
    flowId: 'flw',
    connectionId: 'mcp',
    // Integrations (D-218, D-219): HubSpot connections and Teams channels.
    hubspotConnectionId: 'hsc',
    teamsTargetId: 'ntt',
    // Out-of-office covers (D-280).
    coverId: 'cov',
    // Hand-offs (D-276).
    handoffId: 'hof',
    invitationId: 'inv',
    memberId: 'mem',
    webhookId: 'whk',
    // MCP clients authorised through OAuth (D-266).
    grantId: 'ogr',
    // Shared voices (D-230).
    voiceId: 'voice',
    // Spend alerts (D-284).
    ruleId: 'spa',
  };
  if (name in byName) return one(byName[name] ?? '');
  if (name === 'workspaceId') return t.b.workspaceId;
  if (name === 'id') {
    if (/causation/i.test(action)) return one('cor');
    if (/Approval/.test(action)) return one('apr');
    if (/Knowledge/.test(action)) return one('ks');
    if (/Event/.test(action)) return one('evt');
    return one('run');
  }
  return undefined;
}

/** Inputs that carry B's IDs, shaped as each action's schema expects. */
function inputFor(action: string): unknown {
  const bDomain = `${t.b.slug}.isolation.example`;
  const overrides: Record<string, unknown> = {
    grantContractToAgentAction: { contractId: one('ctr'), granteeId: one('ag') },
    revokeContractFromAgentAction: { contractId: one('ctr'), granteeId: one('ag') },
    grantContractToApiKeyAction: { contractId: one('ctr'), granteeId: one('key') },
    revokeContractFromApiKeyAction: { contractId: one('ctr'), granteeId: one('key') },
    decideApprovalAction: { decision: 'approved' },
    // D-279, D-280, D-282: B's member as delegate or cover, B's browser device.
    delegateApprovalAction: { toUserId: one('usr') },
    saveOutOfOfficeAction: {
      coverUserId: one('usr'),
      startsOn: '2026-12-10',
      endsOn: '2026-12-12',
    },
    removePushDeviceAction: { id: one('psh') },
    markNotificationReadAction: { id: one('ntf') },
    rotateScimTokenAction: { tokenId: t.b.scimTokenId },
    revokeScimTokenAction: { tokenId: t.b.scimTokenId },
    setScimGroupRoleAction: { groupId: one('grp'), role: 'viewer' },
    archiveWorkspaceAction: { workspaceId: t.b.workspaceId, confirmName: 'Arvel Apartments' },
    renameWorkspaceAction: { workspaceId: t.b.workspaceId, name: 'Taken over' },
    removeSsoDomainAction: { domain: bDomain },
    verifySsoDomainAction: { domain: bDomain },
    saveAgentBudgetAction: { dailyBudgetPence: 100 },
    loadRunsAction: { flowId: one('flw') },
    // D-309: Jev's key and model are organisation-wide; only A's own engine is reachable, so
    // these run past validation on A's engine (with the fake Jev client) and B's digest stays.
    setUpDecisionEngineAction: { engine: 'jev', apiKey: 'jev-isolation-key-0000000000' },
    rotateDecisionEngineKeyAction: { engine: 'jev', apiKey: 'jev-isolation-key-1111111111' },
    setDecisionEngineModelAction: { engine: 'jev', model: 'jev-preview' },
    // D-275: an assignee of B's HubSpot account.
    saveHandoffSettingsAction: {
      bellRole: 'approver',
      teams: true,
      hubspot: true,
      hubspotComment: true,
      hubspotAssignees: [{ connectionId: one('hsc'), actorId: 'A-1', name: 'Front desk' }],
    },
  };
  if (action in overrides) return overrides[action];
  return {
    id: one('run'),
    runId: one('run'),
    flowId: one('flw'),
    agentId: one('ag'),
    contractId: one('ctr'),
    eventId: one('evt'),
    workspaceId: t.b.workspaceId,
  };
}

function argument(action: string, name: string): unknown {
  const id = idArgument(action, name);
  if (id) return id;
  if (name === 'since') return new Date(0).toISOString();
  if (['paused', 'enabled'].includes(name)) return true;
  if (['confirmName', 'typed'].includes(name)) return 'Arvel Apartments';
  if (name === 'version') return 1;
  if (name === 'role') return 'viewer';
  if (name === 'toolName') return 'check_availability';
  // D-243: a CRM action that needs no HubSpot call, so the tenant check is what refuses.
  if (name === 'hubspotAction') return 'update_contact';
  if (name === 'provider') return 'anthropic';
  // D-307: decision engines are organisation-wide; A's own engine is the only one reachable.
  if (name === 'engine') return 'jev';
  if (name === 'conversationId') return 'isolation-conversation';
  if (name === 'query') return one('run');
  return inputFor(action);
}

/** True when the action passed one of B's IDs positionally or inside a crafted input. */
function aimsAtB(action: string, names: string[]): boolean {
  return names.some((name) => idArgument(action, name) !== undefined) || action in OVERRIDDEN();
}
const OVERRIDDEN = () =>
  Object.fromEntries(
    [
      'grantContractToAgentAction',
      'revokeContractFromAgentAction',
      'grantContractToApiKeyAction',
      'revokeContractFromApiKeyAction',
      'markNotificationReadAction',
      'delegateApprovalAction',
      'saveOutOfOfficeAction',
      'removePushDeviceAction',
      'rotateScimTokenAction',
      'revokeScimTokenAction',
      'setScimGroupRoleAction',
      'archiveWorkspaceAction',
      'renameWorkspaceAction',
      'removeSsoDomainAction',
      'verifySsoDomainAction',
      'saveHandoffSettingsAction',
    ].map((name) => [name, true]),
  );

interface Outcome {
  action: string;
  variant: string;
  kind: 'not_found_page' | 'redirect' | 'refused' | 'ok' | 'threw';
  detail: string;
  leaked: string[];
}

async function call(action: string, fn: AnyFn, args: unknown[], variant: string): Promise<Outcome> {
  try {
    const value = await fn(...args);
    const result = value as { ok?: boolean; code?: string; error?: string } | undefined;
    const refused = result?.ok === false;
    return {
      action,
      variant,
      kind: refused ? 'refused' : 'ok',
      detail: refused ? `${result?.code ?? ''} ${result?.error ?? ''}` : '',
      leaked: leakedIds(value, t.foreign, args),
    };
  } catch (error) {
    const digest = (error as { digest?: string }).digest;
    const message = error instanceof Error ? error.message : String(error);
    return {
      action,
      variant,
      kind:
        digest === 'NEXT_NOT_FOUND'
          ? 'not_found_page'
          : digest === 'NEXT_REDIRECT'
            ? 'redirect'
            : 'threw',
      detail: message,
      leaked: leakedIds(message, t.foreign, args),
    };
  }
}

beforeAll(async () => {
  pg = await startPostgres({ migrate });
  process.env.DATABASE_URL = pg.appUrl;
  process.env.DATABASE_OWNER_URL = pg.ownerUrl;
  process.env.BETTER_AUTH_URL ??= 'http://127.0.0.1:3000';
  process.env.BETTER_AUTH_SECRET ??= 'isolation-suite-secret-isolation-suite-secret';
  process.env.SMTP_URL ??= 'smtp://127.0.0.1:1';
  process.env.WEIR_MODEL_PROVIDERS ??= 'fake';
  t = await seedIsolationTenants(pg);
  session.current = {
    user: {
      id: t.a.ownerId,
      name: 'Morgan West',
      email: t.a.actor.user.email,
      twoFactorEnabled: true,
    },
    session: { authMethod: 'passkey' },
  };
  actions = [];
  for (const file of readdirSync(ACTIONS_DIR)
    .filter((f) => /^[a-z-]+\.ts$/.test(f))
    .sort()) {
    const module = (await import(/* @vite-ignore */ `./${file}`)) as Record<string, unknown>;
    for (const [name, value] of Object.entries(module)) {
      if (typeof value === 'function') actions.push([name, value as AnyFn]);
    }
  }
}, 600_000);

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('server actions called as tenant A', () => {
  const workspaceActions = () =>
    actions.filter(([name]) => !(name in PERSON_SCOPED) && !(name in TENANT_IN_INPUT));

  it('are each a workspace action or classified', () => {
    expect(actions.length).toBeGreaterThan(130);
    const unclassified = workspaceActions()
      .filter(([, fn]) => !['params', 'rawParams'].includes(parameterNames(fn)[0] ?? ''))
      .map(([name, fn]) => `${name}(${parameterNames(fn).join(', ')})`);
    expect(unclassified).toEqual([]);
  });

  it('answer 404 under B’s URL, refuse B’s IDs under A’s URL, leak nothing and change nothing of B’s', async () => {
    const before = await tenantDigest(pg, t.b.orgId);
    const outcomes: Outcome[] = [];
    const foreignUrls = [
      ['B’s organisation and workspace', { org: t.b.slug, ws: t.b.workspaceId }],
      ['A’s organisation, B’s workspace', { org: t.a.slug, ws: t.b.workspaceId }],
    ] as const;
    const own = { org: t.a.slug, ws: t.a.workspaceId };

    for (const [name, fn] of workspaceActions()) {
      const names = parameterNames(fn).slice(1);
      const args = names.map((p) => argument(name, p));
      for (const [variant, params] of foreignUrls) {
        outcomes.push(await call(name, fn, [params, ...args], variant));
      }
      outcomes.push(await call(name, fn, [own, ...args], 'A’s URL, B’s IDs'));
    }
    for (const [name, build] of Object.entries(TENANT_IN_INPUT)) {
      const fn = actions.find(([n]) => n === name)?.[1];
      if (!fn) throw new Error(`${name} is not exported any more.`);
      outcomes.push(await call(name, fn, build(t.b.slug, t.b.workspaceId), 'B’s URL'));
    }

    const failures: string[] = [];
    for (const o of outcomes) {
      if (o.leaked.length > 0)
        failures.push(`${o.action} [${o.variant}] leaked ${o.leaked.join(', ')}`);
      if (o.variant !== 'A’s URL, B’s IDs') {
        if (o.kind !== 'not_found_page')
          failures.push(`${o.action} [${o.variant}] ${o.kind} ${o.detail}`);
        continue;
      }
      const fn = actions.find(([n]) => n === o.action)?.[1];
      const names = fn ? parameterNames(fn).slice(1) : [];
      if (aimsAtB(o.action, names) && o.kind === 'ok') {
        failures.push(`${o.action} [${o.variant}] accepted B’s IDs`);
      }
    }
    const summary = new Map<string, number>();
    for (const o of outcomes) summary.set(o.kind, (summary.get(o.kind) ?? 0) + 1);
    const counts = `Server action isolation outcomes: ${JSON.stringify(Object.fromEntries(summary))}`;
    expect(failures, counts).toEqual([]);
    // Most calls must stop at tenant resolution or a not-found, not only at input validation.
    expect(summary.get('not_found_page') ?? 0, counts).toBeGreaterThan(200);

    const after = await tenantDigest(pg, t.b.orgId);
    const changed = [...before].filter(([table, digest]) => after.get(table) !== digest);
    expect(changed.map(([table]) => table)).toEqual([]);
  });
});
