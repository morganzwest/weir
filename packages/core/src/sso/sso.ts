// SAML single sign-on services (T7.3, FR-12, D-03, D-37, D-38, D-158, ADR 0003): the Settings card
// (identity provider, domains with DNS verification, JIT, enable and enforce with a break-glass
// Owner) and sign-in (discovery by work email, the AuthnRequest, and the response with JIT
// provisioning). Every database access goes through withTenant() (golden rule 1); every change
// appends `sso.updated` or `member.joined` to the primary workspace chain (D-09). Ledger
// summaries and logs carry no personal data (D-95, golden rule 8).

import { randomBytes } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { roleCan } from '@weir/auth/authz';
import { isTwoFactorCompliant, memberTwoFactor } from '@weir/auth/two-factor-policy';
import {
  discoverSsoDomain,
  emailDomain,
  isId,
  type MemberId,
  newId,
  type OrgId,
  schema,
  type TenantCtx,
  type Tx,
  type UserId,
  type WorkspaceId,
  withTenant,
} from '@weir/db';
import { append } from '@weir/ledger';
import {
  Conflict,
  DEFAULT_SSO_ATTRIBUTE_MAP,
  Forbidden,
  isIdpUrl,
  NotFound,
  SSO_COPY,
  SSO_DOMAIN_LIMIT,
  type SsoAttributeMap,
  type SsoJitRole,
  ssoAccessInputSchema,
  ssoConnectionInputSchema,
  ssoDomainInputSchema,
  ssoStartSchema,
  ssoVerificationRecord,
  ValidationFailed,
} from '@weir/schemas';
import { createLogger, span } from '@weir/telemetry';
import { and, asc, count, eq, inArray, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { parseInput } from '../flows/access';
import { revokeAccountAccess } from '../identity/account-access';
import { fetchIdpMetadata } from './metadata-fetch';
import {
  authorizeUrl,
  certificateExpiry,
  certificateFingerprint,
  type IdpDescriptor,
  identityFromProfile,
  normaliseCertificate,
  parseIdpMetadata,
  SamlConfigError,
  type SamlRequestCache,
  SamlResponseError,
  type ServiceProvider,
  serviceProvider,
  spMetadataXml,
  validateResponse,
} from './saml';

const { members, organisations, passkeys, sessions, ssoConnections, ssoDomains, users } = schema;
const logger = createLogger({ serviceName: 'weir-core' }).child({ component: 'sso' });

const FORBIDDEN =
  'Your role does not allow this action. Ask an owner or admin of your organisation for access.';

/** FR-90 actor for sign-in and provisioning, which no signed-in user performs. */
export const SSO_ACTOR = { kind: 'system', id: 'sso', label: 'SSO' } as const;

const JIT_ROLE_LABELS: Record<SsoJitRole, string> = {
  viewer: 'Viewer',
  approver: 'Approver',
  builder: 'Builder',
};

/** Who uses the Single sign-on card: the console request's tenant, role and user. */
export interface SsoActor {
  tenant: TenantCtx;
  role: string;
}

export interface SsoDeps {
  now?: () => Date;
  /** Fetches metadata from a URL; replaced in tests. */
  fetchMetadata?: (url: string) => Promise<string>;
  /** TXT records of a domain; replaced in tests. */
  resolveTxt?: (domain: string) => Promise<string[][]>;
}

// --- Defaults for the network calls ------------------------------------------------------------

/** HTTPS GET through the SSRF guard, no redirects, a 10 s timeout and the 1 MB limit (D-158). */
const fetchMetadataOverHttps = (url: string) => fetchIdpMetadata(url);

/**
 * Real DNS, unless `WEIR_ALLOW_FAKE_DNS=true` and `WEIR_SSO_TEST_DNS` holds a JSON map of
 * domain to TXT strings (test and demo stacks only, D-158).
 */
function defaultTxtResolver(env: NodeJS.ProcessEnv = process.env) {
  return async (domain: string): Promise<string[][]> => {
    if (env.WEIR_ALLOW_FAKE_DNS === 'true' && env.WEIR_SSO_TEST_DNS) {
      const map = JSON.parse(env.WEIR_SSO_TEST_DNS) as Record<string, string[] | undefined>;
      return (map[domain] ?? []).map((record) => [record]);
    }
    try {
      return await resolveTxt(domain);
    } catch {
      return [];
    }
  };
}

// --- Helpers -------------------------------------------------------------------------------------

function assertManage(actor: SsoActor): void {
  if (!roleCan(actor.role, 'sso:manage')) throw new Forbidden(FORBIDDEN);
}

function configInvalid(error: SamlConfigError): ValidationFailed {
  return new ValidationFailed(error.message, [{ path: error.field, message: error.message }]);
}

interface OrgScope {
  ctx: TenantCtx;
  primaryWorkspaceId: WorkspaceId;
  slug: string;
}

/** Adds the primary workspace (D-09) to the context so the ledger can be written. */
async function orgScope(tenant: TenantCtx): Promise<OrgScope> {
  const [org] = await withTenant({ ...tenant, workspaceIds: [] }, (tx) =>
    tx
      .select({ primary: organisations.primaryWorkspaceId, slug: organisations.slug })
      .from(organisations)
      .where(eq(organisations.id, tenant.orgId)),
  );
  if (!org?.primary) throw new NotFound('Organisation not found.');
  const workspaceIds = tenant.workspaceIds.includes(org.primary)
    ? tenant.workspaceIds
    : [...tenant.workspaceIds, org.primary];
  return { ctx: { ...tenant, workspaceIds }, primaryWorkspaceId: org.primary, slug: org.slug };
}

function ledgerSso(tx: Tx, scope: OrgScope, summary: string, payload: Record<string, unknown>) {
  return append(tx, scope.ctx, {
    workspaceId: scope.primaryWorkspaceId,
    type: 'sso.updated',
    actor: scope.ctx.actor,
    subject: { kind: 'sso', id: scope.ctx.orgId },
    summary,
    payload,
  });
}

/**
 * Ends the sessions that "Enforce SSO" would no longer allow: those of members with an address on
 * one of the organisation's verified domains that did not come from SSO. SSO sessions, members with
 * other addresses (who cannot use this SSO) and the break-glass Owner keep theirs.
 */
async function endSessionsWithoutSso(
  tx: Tx,
  orgId: OrgId,
  breakGlassUserId: UserId | null,
): Promise<void> {
  const verified = await tx
    .select({ domain: ssoDomains.domain })
    .from(ssoDomains)
    .where(and(eq(ssoDomains.orgId, orgId), isNotNull(ssoDomains.verifiedAt)));
  const domains = new Set<string | null>(verified.map((row) => row.domain));
  const people = await tx
    .select({ userId: members.userId, email: users.email })
    .from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(eq(members.orgId, orgId));
  const userIds = people
    .filter((p) => p.userId !== breakGlassUserId && domains.has(emailDomain(p.email)))
    .map((p) => p.userId);
  if (userIds.length === 0) return;
  await tx
    .delete(sessions)
    .where(
      and(
        inArray(sessions.userId, userIds),
        or(isNull(sessions.authMethod), ne(sessions.authMethod, 'sso')),
      ),
    );
}

// --- Settings card -------------------------------------------------------------------------------

interface SsoCertificateView {
  fingerprint: string;
  expiresAt: string;
}

export interface SsoDomainView {
  domain: string;
  verified: boolean;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  /** The TXT record value to publish. */
  record: string;
}

export interface SsoSettings {
  canManage: boolean;
  sp: ServiceProvider;
  enabled: boolean;
  enforced: boolean;
  connection: {
    idpEntityId: string;
    idpSsoUrl: string;
    metadataUrl: string | null;
    certificates: SsoCertificateView[];
    attributeMap: SsoAttributeMap;
    jitEnabled: boolean;
    jitDefaultRole: SsoJitRole;
    breakGlassUserId: UserId | null;
    updatedAt: string;
  } | null;
  domains: SsoDomainView[];
  /** Active Owners, the break-glass candidates. */
  owners: { userId: UserId; name: string }[];
  defaultAttributeMap: SsoAttributeMap;
}

/** The Single sign-on card. Members without `sso:manage` see only whether SSO is on. */
export async function getSsoSettings(actor: SsoActor, baseUrl: string): Promise<SsoSettings> {
  const { tenant } = actor;
  const canManage = roleCan(actor.role, 'sso:manage');
  const sp = serviceProvider(baseUrl, tenant.orgId);
  return span('sso.settings', { orgId: tenant.orgId }, () =>
    withTenant(tenant, async (tx) => {
      const [org] = await tx
        .select({ enforced: organisations.ssoEnforced })
        .from(organisations)
        .where(eq(organisations.id, tenant.orgId));
      const [row] = await tx
        .select()
        .from(ssoConnections)
        .where(eq(ssoConnections.orgId, tenant.orgId));
      const base = {
        canManage,
        sp,
        enabled: row?.enabled ?? false,
        enforced: org?.enforced ?? false,
        defaultAttributeMap: { ...DEFAULT_SSO_ATTRIBUTE_MAP },
      };
      if (!canManage) return { ...base, connection: null, domains: [], owners: [] };
      const domainRows = await tx
        .select()
        .from(ssoDomains)
        .where(eq(ssoDomains.orgId, tenant.orgId))
        .orderBy(asc(ssoDomains.domain));
      const owners = await tx
        .select({ userId: members.userId, name: users.name })
        .from(members)
        .innerJoin(users, eq(users.id, members.userId))
        .where(
          and(
            eq(members.orgId, tenant.orgId),
            eq(members.role, 'owner'),
            eq(members.status, 'active'),
          ),
        )
        .orderBy(asc(users.name));
      return {
        ...base,
        connection: row
          ? {
              idpEntityId: row.idpEntityId,
              idpSsoUrl: row.idpSsoUrl,
              metadataUrl: row.metadataUrl,
              certificates: row.idpCertificates.map((pem) => ({
                fingerprint: certificateFingerprint(pem),
                expiresAt: certificateExpiry(pem),
              })),
              attributeMap: row.attributeMap,
              jitEnabled: row.jitEnabled,
              jitDefaultRole: row.jitDefaultRole as SsoJitRole,
              breakGlassUserId: row.breakGlassUserId,
              updatedAt: row.updatedAt,
            }
          : null,
        domains: domainRows.map((d) => ({
          domain: d.domain,
          verified: d.verifiedAt !== null,
          verifiedAt: d.verifiedAt,
          lastCheckedAt: d.lastCheckedAt,
          record: ssoVerificationRecord(d.verificationToken),
        })),
        owners,
      };
    }),
  );
}

async function descriptorFor(
  input: ReturnType<typeof ssoConnectionInputSchema.parse>,
  deps: SsoDeps,
  now: Date,
  storedCertificates: string[],
): Promise<IdpDescriptor> {
  try {
    if (input.source === 'url') {
      const url = (input.metadataUrl ?? '').trim();
      const xml = await (deps.fetchMetadata ?? fetchMetadataOverHttps)(url);
      try {
        return parseIdpMetadata(xml, now);
      } catch (error) {
        // A URL that returns something other than metadata is a URL problem for the admin.
        if (error instanceof SamlConfigError && error.field === 'metadataXml') {
          throw new SamlConfigError('metadataUrl', error.message);
        }
        throw error;
      }
    }
    if (input.source === 'xml') return parseIdpMetadata(input.metadataXml ?? '', now);
    return {
      entityId: (input.idpEntityId ?? '').trim(),
      ssoUrl: (input.idpSsoUrl ?? '').trim(),
      // Manual entry may leave the certificate empty to keep the stored ones.
      certificates: input.certificate?.trim()
        ? [normaliseCertificate(input.certificate, now)]
        : storedCertificates.length > 0
          ? storedCertificates
          : (() => {
              throw new SamlConfigError('certificate', SSO_COPY.certificateRequired);
            })(),
    };
  } catch (error) {
    if (error instanceof SamlConfigError) throw configInvalid(error);
    throw error;
  }
}

const CONNECTION_KEYS = {
  idp: 'identity provider',
  certificates: 'signing certificate',
  attributeMap: 'attribute mapping',
  jitEnabled: 'just-in-time provisioning',
  jitDefaultRole: 'default role',
} as const;

/** Saves the identity provider form and writes `sso.updated` with the changed keys (D-158). */
export async function saveSsoConnection(
  actor: SsoActor,
  input: unknown,
  deps: SsoDeps = {},
): Promise<{ changed: string[] }> {
  assertManage(actor);
  const parsed = parseInput(ssoConnectionInputSchema, input, 'Check the highlighted fields.');
  const now = (deps.now ?? (() => new Date()))();
  const scope = await orgScope(actor.tenant);
  const [stored] = await withTenant(scope.ctx, (tx) =>
    tx
      .select({ certificates: ssoConnections.idpCertificates })
      .from(ssoConnections)
      .where(eq(ssoConnections.orgId, scope.ctx.orgId)),
  );
  const idp = await descriptorFor(parsed, deps, now, stored?.certificates ?? []);
  if (!isIdpUrl(idp.ssoUrl)) {
    throw configInvalid(new SamlConfigError('idpSsoUrl', SSO_COPY.ssoUrlInvalid));
  }
  return span('sso.save_connection', { orgId: scope.ctx.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const [before] = await tx
        .select()
        .from(ssoConnections)
        .where(eq(ssoConnections.orgId, scope.ctx.orgId))
        .for('update');
      const next = {
        idpEntityId: idp.entityId,
        idpSsoUrl: idp.ssoUrl,
        idpCertificates: idp.certificates,
        metadataUrl: parsed.source === 'url' ? (parsed.metadataUrl ?? '').trim() : null,
        attributeMap: parsed.attributeMap,
        jitEnabled: parsed.jitEnabled,
        jitDefaultRole: parsed.jitDefaultRole,
      };
      const fingerprints = (pems: string[]) => pems.map(certificateFingerprint);
      const view = (
        row: (Omit<typeof next, 'jitDefaultRole'> & { jitDefaultRole: string }) | undefined,
      ) => ({
        idp: row ? { entityId: row.idpEntityId, ssoUrl: row.idpSsoUrl } : null,
        certificates: row ? fingerprints(row.idpCertificates) : [],
        // jsonb reorders keys, so compare in a fixed order.
        attributeMap: row
          ? {
              email: row.attributeMap.email,
              firstName: row.attributeMap.firstName,
              lastName: row.attributeMap.lastName,
              displayName: row.attributeMap.displayName,
            }
          : null,
        jitEnabled: row?.jitEnabled ?? null,
        jitDefaultRole: row?.jitDefaultRole ?? null,
      });
      const b = view(before);
      const a = view(next);
      const changed = (Object.keys(CONNECTION_KEYS) as (keyof typeof CONNECTION_KEYS)[]).filter(
        (key) => JSON.stringify(b[key]) !== JSON.stringify(a[key]),
      );
      if (before && changed.length === 0 && before.metadataUrl === next.metadataUrl) {
        return { changed: [] };
      }
      if (before) {
        await tx.update(ssoConnections).set(next).where(eq(ssoConnections.orgId, scope.ctx.orgId));
      } else {
        await tx.insert(ssoConnections).values({ orgId: scope.ctx.orgId, ...next });
      }
      const pick = (v: typeof a) => Object.fromEntries(changed.map((key) => [key, v[key]]));
      await ledgerSso(
        tx,
        scope,
        before
          ? `Single sign-on changed: ${changed.map((key) => CONNECTION_KEYS[key]).join(', ') || 'metadata URL'}`
          : 'Single sign-on identity provider added',
        { before: before ? pick(b) : null, after: pick(a) },
      );
      return { changed };
    }),
  );
}

/** Adds an unverified domain with a fresh verification token. */
export async function addSsoDomain(actor: SsoActor, input: unknown): Promise<SsoDomainView> {
  assertManage(actor);
  const { domain } = parseInput(ssoDomainInputSchema, input, SSO_COPY.domainInvalid);
  const scope = await orgScope(actor.tenant);
  return withTenant(scope.ctx, async (tx) => {
    const existing = await tx
      .select({ domain: ssoDomains.domain })
      .from(ssoDomains)
      .where(eq(ssoDomains.orgId, scope.ctx.orgId));
    if (existing.some((row) => row.domain === domain)) throw new Conflict(SSO_COPY.domainExists);
    if (existing.length >= SSO_DOMAIN_LIMIT) {
      throw new ValidationFailed(SSO_COPY.domainLimit, [
        { path: 'domain', message: SSO_COPY.domainLimit },
      ]);
    }
    const token = randomBytes(16).toString('hex');
    await tx
      .insert(ssoDomains)
      .values({ orgId: scope.ctx.orgId, domain, verificationToken: token });
    await ledgerSso(tx, scope, 'Single sign-on domain added', { domain });
    return {
      domain,
      verified: false,
      verifiedAt: null,
      lastCheckedAt: null,
      record: ssoVerificationRecord(token),
    };
  });
}

function isUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  while (current instanceof Error) {
    if ((current as { code?: unknown }).code === '23505') return true;
    current = current.cause;
  }
  return false;
}

/** Looks for `weir-verification=<token>` in the domain's TXT records (D-03). */
export async function verifySsoDomain(
  actor: SsoActor,
  input: unknown,
  deps: SsoDeps = {},
): Promise<SsoDomainView> {
  assertManage(actor);
  const { domain } = parseInput(ssoDomainInputSchema, input, SSO_COPY.domainInvalid);
  const now = (deps.now ?? (() => new Date()))().toISOString();
  const scope = await orgScope(actor.tenant);
  const [row] = await withTenant(scope.ctx, (tx) =>
    tx
      .select()
      .from(ssoDomains)
      .where(and(eq(ssoDomains.orgId, scope.ctx.orgId), eq(ssoDomains.domain, domain))),
  );
  if (!row) throw new NotFound('Domain not found.');
  const record = ssoVerificationRecord(row.verificationToken);
  const view = (verifiedAt: string | null): SsoDomainView => ({
    domain,
    verified: verifiedAt !== null,
    verifiedAt,
    lastCheckedAt: now,
    record,
  });
  if (row.verifiedAt) return { ...view(row.verifiedAt), lastCheckedAt: row.lastCheckedAt };

  const records = await (deps.resolveTxt ?? defaultTxtResolver())(domain);
  const found = records.some((parts) => parts.join('').trim() === record);
  const where = and(eq(ssoDomains.orgId, scope.ctx.orgId), eq(ssoDomains.domain, domain));
  if (!found) {
    await withTenant(scope.ctx, (tx) =>
      tx.update(ssoDomains).set({ lastCheckedAt: now }).where(where),
    );
    throw new ValidationFailed(SSO_COPY.domainNotVerified, [
      { path: 'domain', message: SSO_COPY.domainNotVerified },
    ]);
  }
  try {
    await withTenant(scope.ctx, async (tx) => {
      await tx.update(ssoDomains).set({ verifiedAt: now, lastCheckedAt: now }).where(where);
      // While SSO is enforced, it covers the new domain from now on.
      const [enforcing] = await tx
        .select({ breakGlassUserId: ssoConnections.breakGlassUserId })
        .from(ssoConnections)
        .innerJoin(organisations, eq(organisations.id, ssoConnections.orgId))
        .where(and(eq(ssoConnections.orgId, scope.ctx.orgId), eq(organisations.ssoEnforced, true)));
      if (enforcing) await endSessionsWithoutSso(tx, scope.ctx.orgId, enforcing.breakGlassUserId);
      await ledgerSso(tx, scope, 'Single sign-on domain verified', { domain });
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new Conflict(SSO_COPY.domainTaken);
    throw error;
  }
  return view(now);
}

/**
 * Removes a domain. Removing the last verified domain also turns single sign-on and enforcement
 * off, since nobody could use them.
 */
export async function removeSsoDomain(actor: SsoActor, input: unknown): Promise<void> {
  assertManage(actor);
  const { domain } = parseInput(ssoDomainInputSchema, input, SSO_COPY.domainInvalid);
  const scope = await orgScope(actor.tenant);
  await withTenant(scope.ctx, async (tx) => {
    const deleted = await tx
      .delete(ssoDomains)
      .where(and(eq(ssoDomains.orgId, scope.ctx.orgId), eq(ssoDomains.domain, domain)))
      .returning({ verifiedAt: ssoDomains.verifiedAt });
    if (deleted.length === 0) throw new NotFound('Domain not found.');
    const remaining = await tx
      .select({ domain: ssoDomains.domain })
      .from(ssoDomains)
      .where(and(eq(ssoDomains.orgId, scope.ctx.orgId), isNotNull(ssoDomains.verifiedAt)));
    let turnedOff = false;
    if (remaining.length === 0) {
      const off = await tx
        .update(ssoConnections)
        .set({ enabled: false })
        .where(and(eq(ssoConnections.orgId, scope.ctx.orgId), eq(ssoConnections.enabled, true)))
        .returning({ orgId: ssoConnections.orgId });
      await tx
        .update(organisations)
        .set({ ssoEnforced: false })
        .where(eq(organisations.id, scope.ctx.orgId));
      turnedOff = off.length > 0;
    }
    await ledgerSso(
      tx,
      scope,
      turnedOff
        ? 'Single sign-on domain removed; single sign-on turned off'
        : 'Single sign-on domain removed',
      { domain, ...(turnedOff ? { enabled: false, enforced: false } : {}) },
    );
  });
}

/**
 * "Enable single sign-on" and "Enforce SSO" with the break-glass Owner (D-158), who must have
 * two-factor when chosen. Enforcing, or choosing another break-glass Owner, ends the sessions that
 * are no longer allowed.
 */
export async function updateSsoAccess(
  actor: SsoActor,
  input: unknown,
): Promise<{ enabled: boolean; enforced: boolean; changed: string[] }> {
  assertManage(actor);
  const parsed = parseInput(ssoAccessInputSchema, input, 'Check the highlighted fields.');
  const scope = await orgScope(actor.tenant);
  return span('sso.update_access', { orgId: scope.ctx.orgId }, () =>
    withTenant(scope.ctx, async (tx) => {
      const [connection] = await tx
        .select()
        .from(ssoConnections)
        .where(eq(ssoConnections.orgId, scope.ctx.orgId))
        .for('update');
      const [org] = await tx
        .select({ enforced: organisations.ssoEnforced })
        .from(organisations)
        .where(eq(organisations.id, scope.ctx.orgId));
      if (!connection) {
        throw new ValidationFailed(SSO_COPY.configureFirst, [
          { path: 'enabled', message: SSO_COPY.configureFirst },
        ]);
      }
      const enabled = parsed.enabled;
      const enforced = enabled && parsed.enforced;
      const fail = (path: string, message: string) =>
        new ValidationFailed(message, [{ path, message }]);
      if (enabled && !connection.enabled) {
        const verified = await tx
          .select({ domain: ssoDomains.domain })
          .from(ssoDomains)
          .where(and(eq(ssoDomains.orgId, scope.ctx.orgId), isNotNull(ssoDomains.verifiedAt)))
          .limit(1);
        if (verified.length === 0) throw fail('enabled', SSO_COPY.enableNeedsDomain);
      }
      if (parsed.enforced && !enabled) throw fail('enforced', SSO_COPY.enforceNeedsEnabled);
      let breakGlass = connection.breakGlassUserId;
      if (enforced) {
        const candidate = parsed.breakGlassUserId;
        if (!candidate || !isId('usr', candidate)) {
          throw fail('breakGlassUserId', SSO_COPY.breakGlassRequired);
        }
        const [owner] = await tx
          .select({ totpEnabled: users.twoFactorEnabled })
          .from(members)
          .innerJoin(users, eq(users.id, members.userId))
          .where(
            and(
              eq(members.orgId, scope.ctx.orgId),
              eq(members.userId, candidate),
              eq(members.role, 'owner'),
              eq(members.status, 'active'),
            ),
          );
        if (!owner) throw fail('breakGlassUserId', SSO_COPY.breakGlassNotOwner);
        if (!org?.enforced || candidate !== connection.breakGlassUserId) {
          const [keys] = await tx
            .select({ n: count() })
            .from(passkeys)
            .where(eq(passkeys.userId, candidate));
          const twoFactor = memberTwoFactor({
            totpEnabled: owner.totpEnabled,
            passkeys: Number(keys?.n ?? 0),
          });
          if (!isTwoFactorCompliant(twoFactor)) {
            throw fail('breakGlassUserId', SSO_COPY.breakGlassNeedsTwoFactor);
          }
        }
        if (!org?.enforced && parsed.confirmEnforce !== true) {
          throw fail('confirmEnforce', SSO_COPY.enforceConfirmRequired);
        }
        breakGlass = candidate;
      }
      const before = {
        enabled: connection.enabled,
        enforced: org?.enforced ?? false,
        breakGlass: connection.breakGlassUserId !== null,
      };
      const breakGlassChanged = enforced && breakGlass !== connection.breakGlassUserId;
      const changed = [
        ...(before.enabled !== enabled ? ['enabled'] : []),
        ...(before.enforced !== enforced ? ['enforced'] : []),
        ...(breakGlassChanged ? ['breakGlass'] : []),
      ];
      if (changed.length === 0) return { enabled, enforced, changed };
      await tx
        .update(ssoConnections)
        .set({ enabled, breakGlassUserId: breakGlass })
        .where(eq(ssoConnections.orgId, scope.ctx.orgId));
      await tx
        .update(organisations)
        .set({ ssoEnforced: enforced })
        .where(eq(organisations.id, scope.ctx.orgId));
      if (enforced && (!before.enforced || breakGlassChanged)) {
        await endSessionsWithoutSso(tx, scope.ctx.orgId, breakGlass);
      }
      const words: string[] = [];
      if (before.enabled !== enabled) words.push(enabled ? 'turned on' : 'turned off');
      if (before.enforced !== enforced) words.push(enforced ? 'enforced' : 'no longer enforced');
      if (breakGlassChanged && before.enforced === enforced)
        words.push('break-glass owner changed');
      await ledgerSso(tx, scope, `Single sign-on ${words.join(', ')}`, {
        before: { enabled: before.enabled, enforced: before.enforced },
        // The break-glass owner is identified by ID only (D-95).
        after: { enabled, enforced, breakGlassUserId: enforced ? breakGlass : null },
      });
      return { enabled, enforced, changed };
    }),
  );
}

/** Our SP metadata XML for an organisation (served at `/sso/saml/{orgId}/metadata`). */
export function ssoServiceProviderMetadata(baseUrl: string, orgId: string): string | null {
  if (!isId('org', orgId)) return null;
  return spMetadataXml(serviceProvider(baseUrl, orgId));
}

// --- Sign-in -------------------------------------------------------------------------------------

export interface SsoSignInDeps {
  baseUrl: string;
  cache: SamlRequestCache;
}

export type SsoStartResult = { kind: 'redirect'; url: string } | { kind: 'not-configured' };

/** "Continue with SSO": the IdP URL for the work email's domain, if it signs in with SSO. */
export async function startSsoSignIn(
  input: unknown,
  next: string,
  deps: SsoSignInDeps,
): Promise<SsoStartResult> {
  const { email } = parseInput(ssoStartSchema, input, 'Enter a valid work email address.');
  const domain = emailDomain(email);
  const found = domain ? await discoverSsoDomain(domain) : null;
  if (!found) return { kind: 'not-configured' };
  const ctx: TenantCtx = { orgId: found.orgId, workspaceIds: [], actor: SSO_ACTOR };
  const [connection] = await withTenant(ctx, (tx) =>
    tx
      .select()
      .from(ssoConnections)
      .where(and(eq(ssoConnections.orgId, found.orgId), eq(ssoConnections.enabled, true))),
  );
  if (!connection) return { kind: 'not-configured' };
  const url = await authorizeUrl(
    { ...connection, orgId: connection.orgId },
    serviceProvider(deps.baseUrl, connection.orgId),
    deps.cache,
    next,
  );
  logger.info({ orgId: found.orgId }, 'sso sign-in started');
  return { kind: 'redirect', url };
}

/**
 * The IdP has just proven the address of an account nobody had verified: whatever was set up on
 * it before (a password, passkeys, an authenticator, sessions) came from someone who never proved
 * they own the address, so it is revoked before the account is marked verified (D-168). The
 * person signs in through the IdP from now on and can add a password by resetting it.
 */
async function proveAccount(tx: Tx, userId: UserId): Promise<void> {
  await revokeAccountAccess(tx, userId);
  await tx.update(users).set({ emailVerified: true }).where(eq(users.id, userId));
}

export type SsoCompleteResult =
  | { kind: 'signed-in'; userId: UserId; orgSlug: string; next: string; joined: boolean }
  | { kind: 'no-access' };

/** Why a SAML sign-in failed (logged as a reason code, never with the assertion). */
export type SsoFailureReason =
  | 'unknown_connection'
  | 'invalid_response'
  | 'idp_error'
  | 'missing_email'
  | 'domain_mismatch';

export class SsoSignInFailed extends Error {
  constructor(readonly reason: SsoFailureReason) {
    super(`SSO sign-in failed: ${reason}`);
    this.name = 'SsoSignInFailed';
  }
}

/**
 * The assertion consumer service: validates the response for the organisation in the ACS URL,
 * checks the email belongs to one of its verified domains, then finds the member or provisions
 * them just in time (D-38). The caller creates the session.
 */
export async function completeSsoSignIn(
  orgId: string,
  body: { SAMLResponse?: unknown; RelayState?: unknown },
  deps: SsoSignInDeps,
): Promise<SsoCompleteResult> {
  if (!isId('org', orgId) || typeof body.SAMLResponse !== 'string' || !body.SAMLResponse) {
    throw new SsoSignInFailed('unknown_connection');
  }
  const base: TenantCtx = { orgId: orgId as OrgId, workspaceIds: [], actor: SSO_ACTOR };
  const loaded = await withTenant(base, async (tx) => {
    const [connection] = await tx
      .select()
      .from(ssoConnections)
      .where(and(eq(ssoConnections.orgId, base.orgId), eq(ssoConnections.enabled, true)));
    const domains = await tx
      .select({ domain: ssoDomains.domain })
      .from(ssoDomains)
      .where(and(eq(ssoDomains.orgId, base.orgId), isNotNull(ssoDomains.verifiedAt)));
    return { connection, domains: domains.map((d) => d.domain) };
  });
  const { connection, domains } = loaded;
  if (!connection) throw new SsoSignInFailed('unknown_connection');

  let identity: { email: string; name: string };
  try {
    const profile = await validateResponse(
      connection,
      serviceProvider(deps.baseUrl, base.orgId),
      deps.cache,
      { SAMLResponse: body.SAMLResponse },
    );
    identity = identityFromProfile(profile, connection.attributeMap);
  } catch (error) {
    if (error instanceof SamlResponseError) {
      logger.warn({ orgId, reason: error.reason }, 'sso response refused');
      throw new SsoSignInFailed(error.reason);
    }
    throw error;
  }
  const domain = emailDomain(identity.email);
  if (!domain || !domains.includes(domain)) {
    logger.warn({ orgId, reason: 'domain_mismatch' }, 'sso response refused');
    throw new SsoSignInFailed('domain_mismatch');
  }
  const next = typeof body.RelayState === 'string' ? body.RelayState : '';

  const scope = await orgScope(base);
  const result = await withTenant(scope.ctx, async (tx) => {
    let [user] = await tx
      .select({ id: users.id, emailVerified: users.emailVerified })
      .from(users)
      .where(eq(users.email, identity.email));
    const [member] = user
      ? await tx
          .select({ id: members.id, status: members.status })
          .from(members)
          .where(and(eq(members.orgId, scope.ctx.orgId), eq(members.userId, user.id)))
          .for('update')
      : [];
    if (member?.status === 'active' && user) {
      if (!user.emailVerified) await proveAccount(tx, user.id);
      return { kind: 'signed-in' as const, userId: user.id, joined: false };
    }
    if (member?.status === 'suspended') return { kind: 'no-access' as const };
    if (!member && !connection.jitEnabled) return { kind: 'no-access' as const };

    if (!user) {
      const id = newId('usr');
      await tx
        .insert(users)
        .values({ id, name: identity.name, email: identity.email, emailVerified: true });
      user = { id, emailVerified: true };
    } else if (!user.emailVerified) {
      await proveAccount(tx, user.id);
    }
    const role = connection.jitDefaultRole as SsoJitRole;
    let memberId: MemberId;
    if (member) {
      // A pending invitation (`invited`) is accepted by signing in through the organisation's IdP.
      await tx.update(members).set({ status: 'active' }).where(eq(members.id, member.id));
      memberId = member.id;
    } else {
      memberId = newId('mem');
      await tx.insert(members).values({
        id: memberId,
        orgId: scope.ctx.orgId,
        userId: user.id,
        role,
        status: 'active',
      });
    }
    await append(tx, scope.ctx, {
      workspaceId: scope.primaryWorkspaceId,
      type: 'member.joined',
      actor: SSO_ACTOR,
      subject: { kind: 'member', id: memberId },
      summary: member
        ? 'Invitation accepted through single sign-on'
        : `Member joined through single sign-on as ${JIT_ROLE_LABELS[role]}`,
      payload: { userId: user.id, role: member ? null : role, via: 'saml' },
    });
    return { kind: 'signed-in' as const, userId: user.id, joined: true };
  });
  if (result.kind === 'no-access') {
    logger.warn({ orgId, reason: 'no_access' }, 'sso sign-in refused');
    return result;
  }
  logger.info({ orgId, joined: result.joined }, 'sso sign-in completed');
  return { ...result, orgSlug: scope.slug, next };
}
