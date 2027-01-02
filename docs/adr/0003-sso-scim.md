# ADR 0003: SAML single sign-on and SCIM 2.0 provisioning

- **Status:** Accepted (T7.1 spike; T7.3 implemented the SAML half). Revisit when Better Auth's SSO or SCIM plugin can run against tables under row level security, or when OIDC SSO is scheduled.
- **Date:** 2026-12-06
- **Numbering:** BUILD_PLAN T7.1 names this file `0002-sso-scim.md`; 0002 is the infrastructure ADR, so this one takes the next free number, 0003.
- **Requirements:** FR-12 (SAML 2.0 SSO per organisation, discovered by email domain), FR-13 (SCIM 2.0 `/scim/v2/Users` and `/scim/v2/Groups`, groups to roles), SEC-01 (tenant isolation), SPEC §9 (`ALL /scim/v2/*`, SCIM bearer), SPEC §10 (`sso_providers`, `scim_tokens`)
- **Decisions this builds on:** SSO domains are DNS-verified; SSO satisfies required two-factor; new members get a default role on first sign-in; open protocols and no vendor lock-in (ADR 0002); Better Auth reaches only identity tables; pre-authentication lookups go through SECURITY DEFINER functions; ledger summaries carry no personal data
- **Implemented in:** T7.3 (SAML, this ADR's first half) and T7.4 (SCIM, second half).

## Context

The pinned Better Auth is **1.7.29** (`packages/auth`, `apps/console`). The spike checked the two first-party plugins at the same version:

| Package | What it offers | Data access |
|---|---|---|
| `@better-auth/sso@1.7.29` (4,700 lines; samlify 2.13, xmldom, fast-xml-parser) | OIDC and SAML providers, `/sso/register`, `/sign-in/sso`, `/sso/saml2/callback/:providerId`, SP metadata, InResponseTo checking, optional DNS domain verification, `organizationProvisioning` (adds a `member` row) | Own `ssoProvider` table with `organizationId`, plus direct `adapter.create({ model: 'member' })` for JIT, all through Better Auth's database adapter |
| `@better-auth/scim@1.7.29` (8,000 lines) | `/scim/v2/Users`, `/Groups`, `/Schemas`, `/ResourceTypes`, `/ServiceProviderConfig`; managed bearer tokens; group-to-role "projection" callbacks | Nine new tables (`scimUser`, `scimGroup`, `scimGroupMember`, `scimSubject`, `scimConnectionBinding`, `scimProjectionGrant`, `scimManagedConnection`, `scimManagedCredential`, `scimManagedConnectionEvent`) and direct writes to `user`, all through the adapter |

Both plugins are capable and reasonably hardened (the SSO plugin validates `InResponseTo`, refuses IdP-initiated responses by default and checks signing-cert presence; the SCIM plugin handles filters, PATCH paths and ETags). What disqualifies them for Weir is not quality but **where they write**:

1. **Golden rule 1.** Better Auth's adapter runs on the `weir_app` pool with no tenant context. `members` has RLS, so the plugins' JIT and SCIM membership writes either fail (no `app.org_id`) or would need a BYPASSRLS role, a second privileged path to every tenant's data (SEC-01). The plugin tables themselves (`ssoProvider`, the nine SCIM tables) are tenant data and would have to live outside RLS.
2. **Ledger and audit.** Plugin writes cannot append to the ledger in the same transaction (golden rule 3). Weir needs `sso.updated`, member changes and SCIM changes in the ledger (FR-13).
3. **Surface and blast radius.** The SSO plugin also exposes provider registration and listing routes that we would have to disable one by one (as we already do for the organization plugin), and auth#5 forbids listing providers to anonymous users. The SCIM plugin is large and versioned with Better Auth; every Better Auth upgrade would re-open a SCIM review.
4. **Entra was not available** for the spike (no tenant). Neither plugin was the deciding factor for Entra compatibility: Entra's SAML is standard (signed assertion, RSA-SHA256, HTTP-Redirect AuthnRequest, HTTP-POST response) and its SCIM client follows RFC 7643/7644 with a few documented quirks (string booleans in PATCH, `emails[type eq "work"].value` paths, `externalId` filters), which an own implementation handles as easily as the plugin.

## Decision

### SAML: own implementation on `@node-saml/node-saml`, sessions from Better Auth

Use **`@node-saml/node-saml` 5.x** (the maintained core of passport-saml; xml-crypto signature checking, InResponseTo cache, clock skew, audience and replay checks) for the protocol, Weir tables under RLS for configuration, `@weir/core` for provisioning and the ledger, and Better Auth only to mint the session.

| Concern | Choice |
|---|---|
| Configuration | Tenant tables `sso_connections` (keyed by organisation, one per organisation in v1) and `sso_domains` (keyed by organisation and domain), both with RLS on `org_id`. Written only by `@weir/core` inside `withTenant()`, each change appending `sso.updated` to the organisation's primary workspace chain. SPEC §10's `sso_providers` is this pair. |
| SP identity | Per organisation, so several organisations can use the same IdP tenant: entity ID `{BETTER_AUTH_URL}/sso/saml/{orgId}`, ACS `{BETTER_AUTH_URL}/sso/saml/{orgId}/acs` (HTTP-POST), metadata `{BETTER_AUTH_URL}/sso/saml/{orgId}/metadata`. NameID format: email address. AuthnRequests are not signed in v1 (Entra, Okta, Google and Keycloak accept unsigned requests); responses are. |
| Assertion checks | `wantAssertionsSigned: true` (the assertion signature is mandatory; a signed response wrapping an unsigned assertion is refused), RSA-SHA256 or stronger, `audience` = the SP entity ID, `idpIssuer` = the configured IdP entity ID, `acceptedClockSkewMs` 120 000, `maxAssertionAgeMs` 300 000, `validateInResponseTo: always` (no IdP-initiated sign-in in v1), `rejectReplayedAssertions: true`. Request IDs live in Better Auth's `verifications` table (identifier `saml-request:{id}`, 10 minutes, consumed once), so every web process shares them. |
| Answer shape | Checked before `node-saml` reads a response: at most 350,000 base64 characters (about 260 KB of XML), 2,500 tags, 20 levels, 30 attributes and 8,000 characters in a tag; only tags and text after the XML declaration, so no document type, processing instruction, comment, CDATA or unescaped bracket; and well formed for the strict parser that also reads metadata. We found no identity provider that sends comments or CDATA in a response, and the OpenSAML documentation tells its users to keep both out of a parsed message. |
| Discovery (FR-12, auth#5) | The sign-in page asks for the work email; the domain after `@` is looked up with the SECURITY DEFINER function `sso_discover(domain)`, which returns a row only for a **DNS-verified** domain whose organisation has an **enabled** connection. Unknown domains get one neutral message; providers are never listed. |
| Session | A Better Auth plugin endpoint marked `SERVER_ONLY` (not routable over HTTP) creates the session and sets the signed cookie. The ACS is a Next.js route handler in `apps/console` that validates the response, calls core to provision, calls the server-only endpoint and redirects (303). SSO sign-in skips the OTP screen. |
| Account matching | The asserted email must belong to one of the connection's verified domains; otherwise the response is refused (an IdP cannot sign in users of domains its organisation has not proved). The user is found by email (`users.email` is unique and lower case). |
| JIT | A user who is not a member gets an `active` membership with `jit_default_role` (Viewer, Approver or Builder; never Admin or Owner) when JIT is on, in one `withTenant()` transaction that also creates the user if needed (`email_verified = true`, no password) and appends `member.joined` (new type) with a system actor `SSO`. Suspended members are refused. With JIT off, non-members are refused. |
| Enforce SSO | `organisations.sso_enforced` (exists since migration 0000). When on, people whose email domain is a verified domain of that organisation get a session only through SSO, except the connection's **break-glass Owner** (required to turn enforcement on). Checked through `sso_discover()` in Better Auth's `session.create.before` hook, so it covers every sign-in method, and on `/sign-in/email` before the password is looked at. See "Enforce SSO in detail". |
| Domain verification | TXT record `weir-verification=<token>` at the domain apex, checked on demand with `node:dns` (injectable resolver for tests). A verified domain belongs to one organisation only (partial unique index). |

#### Enforce SSO in detail

| Question | Decision |
|---|---|
| Who it covers | People with an address on a verified domain. A member with another address cannot use this SSO (the response would be refused), so they keep their own sign-in methods. |
| Which methods | All of them, where the session is created: password, passkey, and an authenticator or recovery code for a sign-in that started earlier. Only sessions created by the SSO endpoint pass. A refused sign-in never stores a session. |
| Existing sessions | Switching it on deletes the sessions of members it covers that did not come from SSO. SSO sessions and every session of the break-glass Owner stay. The same happens for a domain verified later and when another break-glass Owner is chosen. |
| Two-factor for the break-glass Owner | Needed when they are chosen: an authenticator app or a passkey. Afterwards, an Owner's session that did not come from SSO must meet the two-factor rule while SSO is enforced, whatever the organisation's own setting: a password session without an authenticator app goes to two-factor set-up first. Sign-in itself is not refused, so a break-glass Owner from before this rule, or one whose authenticator was reset, can always get in and set it up. |
| Keeping a way in | The break-glass Owner cannot be demoted or removed until another one is chosen. If the organisation still has no active break-glass Owner (for example because the account was deleted), its active Owners may sign in without SSO, with the same two-factor rule, until one is chosen. |
| Not covered | API keys, MCP clients and Weir CLI sessions that were already authorised. They end when the membership does, or when they are revoked. A new one needs a console session. |

### SCIM 2.0: own endpoints in `apps/api` (for T7.4)

Build SCIM in `apps/api` (Fastify, SPEC §7) on `@weir/core` services. Do **not** install `@better-auth/scim`.

**Endpoints** (base `https://api.<domain>/scim/v2`, `Content-Type: application/scim+json`, errors use the SCIM error schema `urn:ietf:params:scim:api:messages:2.0:Error` with `status` as a string and `scimType` where RFC 7644 §3.12 defines one, not RFC 9457):

| Method and path | Behaviour |
|---|---|
| `GET /ServiceProviderConfig`, `GET /ResourceTypes`, `GET /Schemas` | Static documents: patch supported, bulk not supported, filter supported (`maxResults` 200), changePassword not supported, sort not supported, etag not supported, one auth scheme `oauthbearertoken`. |
| `GET /Users` | `filter` with `userName eq "…"`, `externalId eq "…"`, `emails[type eq "work"].value eq "…"` (Entra's probes; case-insensitive on `userName`), `startIndex` (1-based) and `count` (default 100, max 200). Returns `ListResponse`. Unsupported filters give `400 invalidFilter`. |
| `GET /Users/{id}` | One member of the token's organisation. |
| `POST /Users` | Create or link (below). `409 uniqueness` if the organisation already has a SCIM user with that `userName` or `externalId`. |
| `PUT /Users/{id}`, `PATCH /Users/{id}` | PATCH ops `add`, `replace`, `remove` on `active`, `displayName`, `name.givenName`, `name.familyName`, `emails[type eq "work"].value`, `externalId`, and path-less `replace` with an object. Accept Entra's string booleans (`"True"`, `"False"`). |
| `DELETE /Users/{id}` | Same as `active: false`, then the SCIM identity row is removed; returns 204. |
| `GET /Groups`, `GET /Groups/{id}` | Filter `displayName eq "…"`, `externalId eq "…"`; `excludedAttributes=members` honoured. |
| `POST /Groups`, `PUT`, `PATCH /Groups/{id}`, `DELETE /Groups/{id}` | PATCH `add`/`remove`/`replace` on `members` (including `members[value eq "…"]` remove paths) and `displayName`. |

**Token model.** One bearer token per organisation (plus one overlapping token during rotation, so at most two active), created and revoked in Settings > Members by `scim:manage` holders. Format `scim_` + 32 random bytes base64url; stored as SHA-256 hex plus the first 12 characters as a lookup prefix, exactly like API keys. Pre-authentication lookup through a SECURITY DEFINER function `scim_token_lookup(prefix)` returning `id, org_id, secret_hash, status, expires_at`; constant-time hash comparison; then every query runs in `withTenant({ orgId, actor: { kind: 'system', id: tokenId, label: 'SCIM' } })`. Tokens are shown once, never logged, have optional expiry, record `last_used_at`, and SCIM requests are rate-limited per token. Table `scim_tokens` (SPEC §10) with RLS.

**User and membership mapping.**

| SCIM | Weir |
|---|---|
| User `id` | the **membership** ID (`mem_…`). Users are global (one email, many organisations); a SCIM client only ever manages its own organisation's membership. |
| `userName` | `users.email`, lower-cased. Must be an email. |
| `emails[primary or type work].value` | must equal `userName` if present. |
| `name.givenName` + `name.familyName`, else `displayName` | `users.name` only when the user was created by SCIM or JIT and belongs to no other organisation; otherwise ignored (another tenant must not rename a shared user). |
| `externalId` | stored per organisation on a `scim_identities` row (`org_id`, `member_id`, `external_id`, `user_name`, timestamps), unique per organisation. |
| `active: false` | membership `status = 'suspended'` and all the user's sessions revoked. `active: true` restores `active`. |
| `password` | ignored (SSO or password reset only). |
| Create for an existing user | link: add a membership to the existing `users` row (email match). The user's credentials are untouched, so this grants nothing over the account. |
| Create for a new user | `users` row with `email_verified = true` and no credential; they sign in with SSO or the reset flow. |
| Owner members | never changed, suspended or deleted by SCIM: `403` with detail "Owners are managed in Weir." |

**Groups to roles (FR-13).** `scim_groups` (`grp_` TypeID, `org_id`, `display_name`, `external_id`, `role` nullable) and `scim_group_members` (`group_id`, `member_id`). Settings > Members maps each group to Admin, Builder, Approver or Viewer (never Owner). A member's role is the **highest** mapped role among their groups; with no mapped group it falls back to `jit_default_role` for SCIM-created memberships and is left alone for memberships created by invite or sign-up. Recompute roles whenever group membership or a mapping changes, in the same transaction.

**Ledger.** Reuse the SPEC §6.6 types with system actor `SCIM`: `member.joined` (provisioned), `member.role` (role recomputed), `member.removed` (DELETE or deprovision), `sso.updated` (token created, rotated or revoked, mapping changed). Summaries name no person: "Member provisioned by SCIM", "Role changed to Builder by SCIM group mapping".

**Tests (T7.4).** Unit tests for filter and PATCH parsing; integration tests in `apps/api` with a Testcontainers Postgres replaying a subset of the Microsoft SCIM validator's request set (create, get by filter, patch replace active, patch emails, group add and remove members, delete) and RFC 7644 examples; an RLS isolation test for every new table.

## Consequences

- Two SAML dependencies (`@node-saml/node-saml`, `@xmldom/xmldom`) in `packages/auth`; no samlify, no Better Auth SSO or SCIM plugins. Better Auth upgrades no longer touch SSO or SCIM behaviour.
- All SSO and SCIM state is tenant data under RLS with ledger entries, consistent with every other tenant table.
- We own protocol edge cases. Mitigations: node-saml does the XML signature work; the Keycloak SAML IdP container (`infra/compose/docker-compose.sso-test.yml`) runs in the integration tests; Entra SAML and SCIM need a manual check before the first enterprise customer (BUILD_PLAN T7.4 "Entra provisioning manual check").
- OIDC SSO (FR-12 stretch) can be added later with `openid-client` on the same `sso_connections` row (a `protocol` column), without revisiting this ADR's data model.
- Single logout is not offered in v1; sessions still end after 12 hours (FR-15) and SCIM deprovisioning revokes them.
