// Tenant isolation, packages/core services (T8.2, SPEC §12.2, SEC-01, SEC-02, D-177).
//
// Every function @weir/core exports is enumerated at run time. Each one that acts for a caller
// (its first parameter is an actor, reader, manager, API key, SCIM principal, ...) is called as
// tenant A with tenant B's IDs, chosen from the parameter names: B's workspace, B's run, agent,
// flow, contract, key, member, invitation, approval, event, SCIM group and so on, in arguments and
// inside inputs. Every call must:
//
//   - refuse when it is pointed at B's workspace (not found, forbidden or invalid);
//   - return nothing of B's: no ID of B's appears in a result or an error, other than the ones
//     the call was given;
//   - change nothing of B's: B's rows are fingerprinted before and after the whole run.
//
// Functions that do not act for a caller (pure helpers, pre-tenant lookups by secret, workers'
// system entry points) must be listed in NOT_CALLER_SCOPED with a reason, so a new export fails
// this suite until someone decides which it is.

import { closeDatabase, configureDatabase, runMigrations } from '@weir/db';
import { startPostgres, type TestPostgres } from '@weir/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { authenticateApiKey } from '../api-keys/authenticate';
import * as core from '../index';
import {
  type IsolationTenants,
  leakedIds,
  seedIsolationTenants,
  tenantDigest,
} from '../test/isolation-fixture';

type AnyFn = (...args: unknown[]) => unknown;

/** Exports that do not act for a caller, with the reason. Everything else is called. */
const NOT_CALLER_SCOPED: Record<string, string> = {
  // Before any tenant exists: they authenticate a secret, token or signed request, or resolve
  // the signed-in person's own memberships. Covered by the api and web suites.
  acceptInvitationAsNewUser: 'invitation link secret',
  acceptInvitationAsUser: 'invitation link secret',
  authenticateApiKey: 'API key secret',
  authenticateScimToken: 'SCIM token secret',
  authenticateWebhookDelivery: 'signed hook delivery',
  viewInvitation: 'invitation link secret',
  signUpOwner: 'creates the install’s organisation',
  hasSetUpToken: 'reads the server’s settings only (ADR 0004)',
  isSetUpToken: 'reads the server’s settings only (ADR 0004)',
  isSignUpOpen: 'install-wide yes or no, no tenant data (ADR 0004)',
  needsSetUp: 'install-wide yes or no, no tenant data (ADR 0004)',
  startSsoSignIn: 'sign-in by email domain',
  completeSsoSignIn: 'signed SAML response',
  resolveWorkspaceAccess: 'the person’s own membership (web suite)',
  resolveLiveWorkspace: 'the person’s own membership (api suite)',
  defaultWorkspace: 'the person’s own membership',
  listMemberOrganisations: 'the person’s own memberships',
  organisationsRequiringTwoFactor: 'the person’s own memberships',
  // Workspace MCP server OAuth (D-263 to D-265): public client registration, the consent screen
  // (the signed-in person's own memberships, web suite) and the token endpoints (api suite).
  registerMcpClient: 'public client registration, no tenant (RFC 7591)',
  checkMcpAuthorizationRequest: 'client request before consent, no tenant',
  denyMcpAuthorization: 'client request before consent, no tenant',
  mcpConsentOptions: 'the person’s own memberships',
  authorizeMcpClient: 'the person’s own membership (web suite)',
  exchangeMcpToken: 'authorization code or refresh token secret (api suite)',
  revokeMcpToken: 'OAuth token secret (api suite)',
  authenticateMcpAccessToken: 'OAuth access token secret (api suite)',
  // The Weir CLI (D-345): its access token is the credential, like an API key's secret.
  authenticateCliAccessToken: 'Weir CLI access token secret (api suite)',
  recordCliSessionUse: 'after authenticateCliAccessToken',
  isCliSessionUsable: 'after authenticateCliAccessToken',
  getMe:
    'after authenticateApiKey or authenticateCliAccessToken: the caller’s own workspace (api suite)',
  // A credential returned by authenticateWebhookDelivery: the hook itself is the tenant.
  receiveWebchatMessage: 'authenticated hook credential (api suite)',
  receiveWebhookDelivery: 'authenticated hook credential (api suite)',
  listWebchatReplies: 'authenticated hook credential (api suite)',
  // System entry points of workers and the api, given a tenant they resolved themselves.
  rollupOrgUsage: 'billing worker',
  usageRollupTargets: 'billing worker',
  rollupOrgSpend: 'billing worker, after rollupOrgUsage (D-283)',
  spendAlertTargets: 'spend_alerts.check worker (D-284)',
  checkOrgSpendAlerts:
    'spend_alerts.check_org worker, for an organisation spendAlertTargets listed',
  readBackupStatus: 'reads the server’s backup status file, no tenant data (ADR 0006)',
  checkOrgBackups: 'backups.check worker (ADR 0006)',
  deliverBackupEmail: 'backups.email worker, for a job checkOrgBackups queued (ADR 0006)',
  sweepRetention: 'retention worker',
  sweepWorkspace: 'retention worker',
  retentionSweepTargets: 'retention worker',
  cancelUnfinishedRuns: 'weirctl restore, before the engine starts (ADR 0006 section 6)',
  clearQueue: 'weirctl restore, before the engine starts (ADR 0006 section 6)',
  restartSchedulesAfterRestore: 'weirctl restore, before the engine starts (ADR 0006 section 6)',
  hubspotPollTargets: 'hubspot.poll worker (D-218)',
  pollHubspotConnection: 'hubspot.poll_connection worker, for a target hubspotPollTargets listed',
  mcpSyncTargets: 'mcp.sync worker (D-302)',
  publishDueSchedules: 'schedule.tick worker, for the flows scheduleTargets listed (ADR 0010)',
  syncMcpConnection: 'mcp.sync_connection worker, for a target mcpSyncTargets listed (D-302)',
  peekMcpSignIn: 'sealed sign-in cookie Weir set; completeMcpSignIn checks the caller (D-300)',
  receiveHubspotWebhook:
    'signed HubSpot webhook: resolves its connection, then checks the signature (D-238)',
  receiveHubspotAppWebhook:
    'signed HubSpot app webhook: checks the signature, then resolves each portal’s connections',
  hubspotWorkflowWorkspaceOptions:
    'signed HubSpot workflow call: only workspaces that connected the calling portal',
  runHubspotCreateEventAction:
    'signed HubSpot workflow call: checks the signature, then resolves the connection',
  processShadowBatch: 'agent.shadow_batch worker, for a job a person started (D-323)',
  syncHubspotItem: 'hubspot.sync worker, for a job a verified webhook queued (D-238)',
  receiveStripeWebhook:
    'signed Stripe webhook: resolves its connection, then checks the signature (D-350)',
  stripeWebhookUrl: 'pure: builds the address Weir gives Stripe for a connection (D-350)',
  receiveAircallWebhook:
    'Aircall webhook: resolves its connection, then checks the token in constant time (D-351)',
  aircallHookUrl: 'pure: builds the address Weir gives Aircall for a connection (D-351)',
  openAircallCredentials:
    'opens a sealed key for the engine, given the row it already read in its tenant (D-351)',
  deliverTeamsNotification: 'notification.teams worker, for a job the notifier queued (D-219)',
  deliverAlertEmail: 'notification.email worker, for a job the notifier queued (D-281)',
  deliverPushAlert: 'notification.push worker, for a job the notifier queued (D-282)',
  knowledgeSyncTargets: 'knowledge.sync worker (D-250)',
  syncSharepointSource: 'knowledge.sync_source worker, for a target knowledgeSyncTargets listed',
  reindexSubjectKeys: 'DSAR index maintenance',
  liveChangesAfter: 'live hub, after resolveLiveWorkspace',
  liveHead: 'live hub, after resolveLiveWorkspace',
  liveTenant: 'live hub, after resolveLiveWorkspace',
  createNotificationListener: 'live hub listener',
  recordApiKeyUse: 'after authenticateApiKey',
  recordScimTokenUse: 'after authenticateScimToken',
  recordMcpGrantUse: 'after authenticateMcpAccessToken',
  listMcpToolsForGrant: 'after authenticateMcpAccessToken (api suite)',
  isApiKeyUsable: 'after authenticateApiKey',
  openMcpCredentials: 'opens a blob under the tenant’s own data key',
  openHubspotToken: 'opens a blob under the tenant’s own data key',
  // D-242: "Connect with HubSpot" configuration and its cookie's route (no tenant data).
  hubspotInstallConfigFromEnv: 'factory (environment)',
  hubspotOAuthClientFromEnv: 'factory (environment)',
  hubspotInstallRoute: 'pure',
  // Inside a transaction the caller already opened with withTenant().
  agentModelGroups: 'runs in the caller’s transaction',
  loadFlowValidationContext: 'runs in the caller’s transaction',
  loadCallableFlows: 'runs in the caller’s transaction (D-244)',
  runAgentTestsAfterChange: 'runs in the caller’s transaction (D-290)',
  // Pure: no database, or global reference data only.
  answerConfidences: 'pure',
  apiKeyActor: 'pure',
  apiKeyRequestContext: 'pure',
  builtInEmbeddingsUrl: 'pure (environment)',
  confidenceHistogram: 'pure',
  flowHealthStatus: 'pure',
  hubspotCallbackKey: 'pure',
  integrationHealth: 'pure',
  isCliSession: 'pure',
  knowledgeHealth: 'pure',
  parseOverviewRange: 'pure',
  pickWorkflowConnection: 'pure: chooses among targets a signed call already resolved',
  shadowThreadFromHubspot: 'pure',
  cliScopesForRole: 'pure',
  contractInputSchema: 'pure',
  approvalDecideBlocked: 'pure',
  canFollowTopic: 'pure',
  permittedLiveTopics: 'pure',
  consoleQueryEmbedder: 'factory',
  currentUsagePeriod: 'pure',
  deriveSetupProgress: 'pure',
  dsarSubjectDigest: 'pure',
  findMcpTool: 'pure',
  flowJsonHash: 'pure',
  formatTurnCost: 'pure',
  mcpAuthOf: 'pure',
  mcpOAuthRequestContext: 'pure',
  mcpToolsFor: 'pure',
  newPlaygroundConversationId: 'pure',
  newSampleFlowRefs: 'pure',
  newWebhookSecret: 'pure',
  pricedChatModels: 'global price list',
  promptHash: 'pure',
  queuedStepResume: 'factory',
  sampleFlowsFor: 'pure',
  scimResourceTypes: 'static SCIM discovery',
  scimSchemas: 'static SCIM discovery',
  scimServiceProviderConfig: 'static SCIM discovery',
  serviceProvider: 'public SAML service provider settings',
  ssoServiceProviderMetadata: 'public SAML service provider metadata',
  secretsVaultFromEnv: 'factory',
  smtpSenderFromEnv: 'factory',
  vapidFromEnv: 'pure',
  signWebhookBody: 'pure',
  verifyWebhookSignature: 'pure',
  webhookSecretPurpose: 'pure',
  closeDatabase: 'pool shutdown',
};

/**
 * Server-side helpers that answer "nothing" rather than not found for an ID that is unknown in
 * the caller's workspace, which is the same answer for another tenant's ID (no existence oracle).
 */
const EMPTY_FOR_UNKNOWN: Record<string, string> = {
  latestTestResponses: 'flow inspector, after the page loaded the flow; an empty list for none',
  latestTestRunId: 'flow inspector, after the page loaded the flow; null when it has no test run',
  getAgentDraft: 'agent page; null for an unknown agent, whoever it belongs to',
};

/** First parameter names that mean "the caller". */
const CALLER_PARAMS = new Set([
  'actor',
  'reader',
  'manager',
  'tester',
  'sender',
  'person',
  'tenant',
  'key',
  'principal',
]);

/** ID parameters and the TypeID prefixes of B's IDs to pass. */
const ID_PARAMS: Record<string, string[]> = {
  agentId: ['ag'],
  runId: ['run'],
  flowId: ['flw'],
  contractId: ['ctr'],
  keyId: ['key'],
  connectionId: ['mcp', 'conn'],
  targetId: ['ntt'],
  coverId: ['cov'],
  ruleId: ['spa'],
  sourceId: ['ks'],
  webhookId: ['whk'],
  approvalId: ['apr'],
  eventId: ['evt'],
  correlationId: ['cor'],
  rawWorkspaceId: ['ws'],
  grantId: ['ogr'],
  voiceId: ['voice'],
  // D-287, D-290: agent tests and test runs.
  caseId: ['atc'],
  testRunId: ['atr'],
  handoffId: ['hof'],
};

/** `id` parameters: which kind of ID, from the function's name. */
function idPrefixesFor(fn: string): string[] {
  if (/ScimUser/.test(fn)) return ['mem'];
  if (/ScimGroup/.test(fn)) return ['grp'];
  if (/Approval/.test(fn)) return ['apr'];
  if (/Event/.test(fn)) return ['evt'];
  if (/Run/.test(fn)) return ['run'];
  return ['run', 'apr', 'evt', 'mem', 'grp'];
}

/** Parameter names of a compiled function (types are gone; destructuring shows as `{}`). */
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
  return names
    .map(
      (p) =>
        p
          .trim()
          .split('=')[0]
          ?.trim()
          .replace(/^\.\.\./, '') ?? '',
    )
    .filter(Boolean)
    .map((p) => (p.startsWith('{') ? '{}' : p));
}

let pg: TestPostgres;
let t: IsolationTenants;
let digestBefore: Map<string, string>;
let callers: Record<string, unknown>;

const SCIM_BASE = 'https://api.weir.test/scim/v2';

/** Inputs that carry IDs inside them, shaped as each service's schema expects. */
function inputFor(fn: string): unknown {
  const f = t.foreign;
  const one = (prefix: string) => f.byPrefix(prefix)[0] ?? `${prefix}_00000000000000000000000000`;
  const bDomain = `${t.b.slug}.isolation.example`;
  const overrides: Record<string, unknown> = {
    changeMemberRole: { memberId: one('mem'), role: 'viewer' },
    removeMember: { memberId: one('mem') },
    resetMemberTwoFactor: { memberId: one('mem') },
    resendInvitation: { invitationId: one('inv') },
    revokeInvitation: { invitationId: one('inv') },
    archiveWorkspace: { workspaceId: t.b.workspaceId, confirmName: 'Arvel Apartments' },
    renameWorkspace: { workspaceId: t.b.workspaceId, name: 'Taken over' },
    revokeScimToken: { tokenId: t.b.scimTokenId },
    rotateScimToken: { tokenId: t.b.scimTokenId },
    setScimGroupRole: { groupId: one('grp'), role: 'viewer' },
    markNotificationRead: { id: one('ntf') },
    removeSsoDomain: { domain: bDomain },
    verifySsoDomain: { domain: bDomain },
    setAgentBudget: { dailyBudgetPence: 100 },
    createSpendAlert: {
      workspaceId: t.b.workspaceId,
      agentId: one('ag'),
      kind: 'daily',
      thresholdPence: 100,
    },
    updateSpendAlert: { kind: 'daily', thresholdPence: 100 },
    decideApproval: { decision: 'approved' },
    delegateApproval: { toUserId: one('usr') },
    saveOutOfOffice: { coverUserId: one('usr'), startsOn: '2026-12-10', endsOn: '2026-12-12' },
    removePushDevice: { id: one('psh') },
    decideApprovalForKey: { decision: 'approved' },
  };
  if (fn in overrides) return overrides[fn];
  // Anything else: every ID field a schema might read, all B's. Strict schemas refuse it, which
  // is a refusal too; lenient ones get B's IDs.
  return {
    id: one('run'),
    runId: one('run'),
    flowId: one('flw'),
    agentId: one('ag'),
    contractId: one('ctr'),
    keyId: one('key'),
    eventId: one('evt'),
    approvalId: one('apr'),
    memberId: one('mem'),
    invitationId: one('inv'),
    workspaceId: t.b.workspaceId,
    correlationId: one('cor'),
    q: one('run'),
  };
}

function argument(fn: string, name: string, workspaceId: string): unknown {
  const f = t.foreign;
  if (name === 'workspaceId') return workspaceId;
  if (name in ID_PARAMS) {
    // HubSpot services take a HubSpot connection ID (D-218); the rest an MCP or HTTP one.
    const prefixes =
      name === 'connectionId' && /Hubspot/.test(fn) ? ['hsc'] : (ID_PARAMS[name] ?? []);
    for (const prefix of prefixes) {
      const id = prefix === 'ws' ? t.b.workspaceId : f.byPrefix(prefix)[0];
      if (id) return id;
    }
    return undefined;
  }
  if (name === 'id')
    return idPrefixesFor(fn)
      .map((p) => f.byPrefix(p)[0])
      .find(Boolean);
  if (fn === 'seedDemoMcpConnection' && name === 'options')
    return { url: 'http://127.0.0.1:9/mcp' };
  if (['deps', 'options', '{}'].includes(name)) return undefined;
  if (name === 'now') return new Date();
  if (name === 'baseUrl') return SCIM_BASE;
  if (['version', 'seq'].includes(name)) return 1;
  if (name === 'since') return new Date(0).toISOString();
  if (['enabled', 'paused'].includes(name)) return true;
  if (name === 'permission') return 'flows:read';
  if (name === 'rawProvider') return 'anthropic';
  if (name === 'name') return 'refund';
  if (name === 'toolName') return 'check_availability';
  // D-243: a HubSpot CRM action that needs no HubSpot call to turn on.
  if (name === 'action' && /Hubspot/.test(fn)) return 'update_contact';
  if (name === 'confirmation') return 'House rules';
  if (name === 'conversationId') return 'isolation-conversation';
  if (['query', 'rawQuery'].includes(name)) {
    return fn === 'searchPalette' ? f.byPrefix('run')[0] : inputFor(fn);
  }
  return inputFor(fn);
}

interface Outcome {
  fn: string;
  variant: string;
  /** One of B's IDs was passed positionally (not only inside an input object). */
  aimed: boolean;
  resolved: boolean;
  error?: { name: string; code: string | undefined; message: string };
  leaked: string[];
}

const TIMEOUT_MS = 5_000;

async function invoke(
  fn: string,
  args: unknown[],
  variant: string,
  aimed: boolean,
): Promise<Outcome> {
  const target = (core as unknown as Record<string, AnyFn>)[fn];
  if (!target) throw new Error(`${fn} is not exported`);
  let timer: NodeJS.Timeout | undefined;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => target(...args)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), TIMEOUT_MS);
      }),
    ]);
    return { fn, variant, aimed, resolved: true, leaked: leakedIds(value, t.foreign, args) };
  } catch (error) {
    const e = error as { name?: string; code?: string; message?: string; detail?: string };
    const text = `${e.message ?? ''} ${e.detail ?? ''}`;
    return {
      fn,
      variant,
      aimed,
      resolved: false,
      error: { name: e.name ?? 'Error', code: e.code, message: text },
      leaked: leakedIds(text, t.foreign, args),
    };
  } finally {
    clearTimeout(timer);
  }
}

const callerScoped = () =>
  Object.entries(core as unknown as Record<string, unknown>)
    .filter((entry): entry is [string, AnyFn] => typeof entry[1] === 'function')
    .filter(([name]) => !/^[A-Z]/.test(name) && !(name in NOT_CALLER_SCOPED));

beforeAll(async () => {
  pg = await startPostgres({ migrate: runMigrations });
  await configureDatabase({ appUrl: pg.appUrl, ownerUrl: pg.ownerUrl });
  t = await seedIsolationTenants(pg);
  const auth = await authenticateApiKey(t.a.apiKey.secret, { now: () => new Date() });
  if (!auth.ok) throw new Error('A’s key did not authenticate.');
  const actor = { ...t.a.actor, ...t.a.actor.tenant };
  callers = {
    actor,
    reader: actor,
    manager: actor,
    tester: actor,
    sender: actor,
    person: actor,
    tenant: actor,
    key: auth.key,
    principal: { tokenId: t.a.scimTokenId, orgId: t.a.orgId },
  };
  digestBefore = await tenantDigest(pg, t.b.orgId);
}, 600_000);

afterAll(async () => {
  await closeDatabase();
  await pg?.stop();
});

describe('@weir/core exports', () => {
  it('are each either called by this suite or listed with a reason', () => {
    const unclassified = callerScoped()
      .filter(([, fn]) => !CALLER_PARAMS.has(parameterNames(fn)[0] ?? ''))
      .map(([name, fn]) => `${name}(${parameterNames(fn).join(', ')})`);
    expect(unclassified).toEqual([]);
    expect(callerScoped().length).toBeGreaterThan(150);
  });

  describe('called as tenant A with tenant B’s IDs', () => {
    const outcomes: Outcome[] = [];

    beforeAll(async () => {
      for (const [name, fn] of callerScoped()) {
        const params = parameterNames(fn);
        const caller = callers[params[0] ?? ''];
        const rest = params.slice(1);
        const takesWorkspace = rest.includes('workspaceId');
        const variants = takesWorkspace
          ? ([
              ['own workspace', t.a.workspaceId],
              ['foreign workspace', t.b.workspaceId],
            ] as const)
          : ([['own workspace', t.a.workspaceId]] as const);
        for (const [variant, workspaceId] of variants) {
          const args = [caller, ...rest.map((p) => argument(name, p, workspaceId))];
          const aimed = rest.some((p) => p in ID_PARAMS || p === 'id');
          outcomes.push(await invoke(name, args, variant, aimed));
        }
      }
    }, 600_000);

    it('reach the services, not only input validation', () => {
      const byResult = new Map<string, number>();
      for (const o of outcomes) {
        const key = o.resolved ? 'resolved' : (o.error?.code ?? o.error?.name ?? 'error');
        byResult.set(key, (byResult.get(key) ?? 0) + 1);
      }
      const summary = `Core isolation outcomes: ${JSON.stringify(Object.fromEntries(byResult))}`;
      expect(byResult.get('not_found') ?? 0, summary).toBeGreaterThan(100);
    });

    it('never return or mention an ID of B’s they were not given', () => {
      const leaks = outcomes
        .filter((o) => o.leaked.length > 0)
        .map((o) => `${o.fn} (${o.variant}): ${o.leaked.join(', ')}`);
      expect(leaks).toEqual([]);
    });

    it('refuse when pointed at B’s workspace', () => {
      const accepted = outcomes
        .filter((o) => o.variant === 'foreign workspace')
        .filter(
          (o) =>
            o.resolved ||
            !['not_found', 'forbidden', 'validation_failed'].includes(o.error?.code ?? ''),
        )
        .map(
          (o) =>
            `${o.fn}: ${o.resolved ? 'resolved' : `${o.error?.name} ${o.error?.code ?? ''} ${o.error?.message ?? ''}`}`,
        );
      expect(accepted).toEqual([]);
    });

    it('answer not found for B’s IDs in A’s own workspace', () => {
      const accepted = outcomes
        .filter((o) => o.variant === 'own workspace' && o.aimed && o.resolved)
        .filter((o) => !(o.fn in EMPTY_FOR_UNKNOWN))
        .map((o) => o.fn);
      expect(accepted).toEqual([]);
    });

    it('called every caller-scoped export', () => {
      expect(new Set(outcomes.map((o) => o.fn)).size).toBe(callerScoped().length);
    });

    it('left B’s data unchanged, row for row', async () => {
      const after = await tenantDigest(pg, t.b.orgId);
      const changed = [...digestBefore].filter(([table, digest]) => after.get(table) !== digest);
      expect(changed.map(([table]) => table)).toEqual([]);
    });
  });
});
