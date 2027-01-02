# Weir threat model (STRIDE)

- **Task:** BUILD_PLAN T8.4 · **Requirements:** SEC-01 to SEC-11, NFR-08
- **Date:** 2026-12-06 · **Owner:** Head of Technology · **Review:** before every release that changes an entry point, and at least every six months
- **Scope:** the five areas with the largest attack surface: the event gateway, the code step sandbox, authentication (passwords, two-factor, passkeys, SAML SSO, SCIM), the workspace MCP server and outbound MCP connectors. Tenancy (RLS, `withTenant`) is the backstop for all of them and is covered by the T8.2 isolation suite.

Each table lists threats by STRIDE category: **S**poofing, **T**ampering, **R**epudiation, **I**nformation disclosure, **D**enial of service, **E**levation of privilege. "Control" names the mechanism and where it lives; "Evidence" names the test that proves it. "Residual" is what we accept, with the reason.

## 1. System and trust boundaries

```
 Internet ──► Caddy (TLS, HSTS, security headers, CSP on api/hooks) ──┬─► web    (console, Better Auth, server actions, SAML ACS)
                                                                      ├─► api    (/v1, MCP server, SCIM, webhooks, SSE)
                                                                      └─► api    (hooks host: inbound webhooks)
 web, api ──► Postgres (weir_app: RLS, no BYPASSRLS) ◄── engine (pg-boss workers) ──► sandbox (isolated network, no DB)
 engine ──► Internet: model providers, HTTP steps, MCP connectors (SSRF guard, pinned DNS, no redirects)
 sandbox ──► engine capability callback only (per-step token)
```

| Boundary | Crosses it | Authenticated by |
|---|---|---|
| B1 Browser to console | people | Better Auth session cookie (`__Secure-`, SameSite=Lax, HttpOnly), CSRF origin check, CSP |
| B2 Client to `/v1` and MCP | systems, agents | API key: SHA-256 hash lookup, 12-char prefix (SEC-04), scopes, workspace binding |
| B3 IdP to console | SAML assertions | IdP signing certificate, audience, InResponseTo, clock skew |
| B4 IdP to SCIM | provisioning | per-organisation SCIM bearer token, hashed, overlapping rotation |
| B5 Partner to hooks | webhooks | HMAC-SHA256 over the raw body, timestamp tolerance 5 min, constant-time compare (SEC-08) |
| B6 Engine to sandbox | code steps | shared `SANDBOX_SECRET` (hashed constant-time compare), isolated network |
| B7 Sandbox to engine | `weir.fetch` | per-execution capability token naming the allowed connections (`ENGINE_CAPABILITY_SECRET`) |
| B8 Engine to the internet | HTTP steps, MCP connectors, models | outbound credentials sealed by the vault (SEC-03); SSRF guard (ADR 0001) |

## 2. Event gateway (`packages/gateway`)

Every event from every source (API, console, flows, agents, MCP, webhooks, channels) goes through `gateway.publish()` (golden rule 2), which runs Authentication, Schema, Permission, Budget, Rate limit, Hop limit, Agent chain and Idempotency in that order (FR-22) and writes the event and its ledger entry in one transaction.

| STRIDE | Threat | Control | Evidence | Residual |
|---|---|---|---|---|
| S | Forged source: a caller claims to be an agent, a flow or another workspace | Source and actor come from the authenticated principal, never the body; API keys are workspace-bound; agents act only through granted contracts (golden rule 5) | `checks/authentication.test.ts`, `checks.int.test.ts`, `apps/api/src/events.int.test.ts` | None known |
| T | Payload that violates the contract schema, or prototype-polluting JSON (`__proto__`) | Ajv schema check per contract; zod at the HTTP boundary; JSON parsed by `JSON.parse` (own properties only) | `checks/contract-checks.test.ts`, `input.test.ts` | Ajv `allErrors` cost is bounded by body limits |
| T | Direct insert into `events` or edits to the ledger | Golden rules 2 and 3; ledger rows are append-only (no UPDATE or DELETE grant to `weir_app`); hash chain with JCS; `ledger_redact()` only | `packages/ledger` verify tests, Ledger page verification | A database owner can still rewrite history; detected by chain verification |
| R | A publisher denies sending an event | Ledger entry per event with actor, source, key ID and correlation, chained hashes | ledger verify E2E (`ledger.spec.ts`) | None |
| I | Event data of one tenant visible to another | RLS on `org_id` and `workspace_id` (SEC-01), `withTenant` only; SSE topics filtered by membership | T8.2 isolation suite, `stream.int.test.ts` | None known |
| I | Personal data in logs or ledger summaries | Golden rule 8: summaries carry IDs and counts, logs carry lengths and hashes | review checklist, `ledger-entry.test.ts` | Tenant-authored event names could contain personal data; documented to customers |
| D | Event floods, replay storms, agent loops | Token-bucket rate limits per key, per source and per channel; idempotency window; hop limit; agent chain limit; budgets | `rate-limit.test.ts`, `hop-limit.test.ts`, `agent-chain.test.ts`, `budget.test.ts` | Limits are per api replica process until shared buckets (single host today, so exact) |
| E | A key with `events:write` triggers a contract it is not granted | Permission check against contract grants and key scopes before any side effect | `checks/permission.ts` tests, `publish.int.test.ts` | None known |

## 3. Code step sandbox (`apps/sandbox`)

Tenant-authored TypeScript runs in a fresh isolated-vm isolate per execution (SPEC §7.5, SEC-05), in its own container with no database access and no internet route.

| STRIDE | Threat | Control | Evidence | Residual |
|---|---|---|---|---|
| S | A process other than the engine calls `/execute` | Bearer `SANDBOX_SECRET`, SHA-256 digests compared with `timingSafeEqual`; sandbox listens only on the internal network | `auth.test.ts`, `server.int.test.ts` "refuses requests without the shared secret" | Secret rotation needs a coordinated restart (runbook) |
| T | Step code changes built-ins or Weir globals to tamper with its result or the next step | Fresh isolate per execution, disposed after; `console`, `crypto`, `weir` frozen, non-writable, non-configurable; result serialised with a `JSON.stringify` captured before the step runs | `escape.test.ts` (prototype pollution, globals), `execute.test.ts` (fresh isolate) | None known |
| T | Prototype pollution of the host through the input or the result (`__proto__` keys) | Values cross the boundary as JSON strings or `ExternalCopy`; host parses with `JSON.parse` | `escape.test.ts` "does not pollute the host with __proto__ keys" | None known |
| R | Code step actions not attributable | Each execution is a run step with the step's logs (capped), duration and result in the run record | engine handler tests | Logs are tenant content, kept in the tenant only |
| I | Escape to the Node host: `require`, `process`, `Buffer`, file system, constructor chains, host callbacks' `Function` | isolated-vm realm has only JS built-ins plus three Weir globals; host callbacks are `ivm.Callback`/`Reference` (the isolate never gets host functions); `import` compiles to a missing `require` | `escape.test.ts` (constructor chains through every callback, `eval`, `caller`), `execute.test.ts` (no require/process/fetch/timers/WebAssembly) | A V8 or isolated-vm zero-day; mitigated by the container (non-root, read-only, all capabilities dropped, seccomp default, isolated network) |
| I | Host paths or frames leak through stack traces | Isolate stacks only name `step.ts` and the bootstrap; `Error.prepareStackTrace` inside the isolate sees isolate frames only | `escape.test.ts` "does not expose host file paths" | None |
| I | Network access to steal data or reach internal services | No `fetch`, sockets or timers in the isolate; the container's network has no internet route; `weir.fetch` goes through the engine to the connection's base URL only, relative paths only | `server.int.test.ts` "cannot reach the internet", `execute.test.ts` "refuses absolute URLs" | None |
| D | Infinite loops, never-settling promises, microtask floods, `Atomics.wait`, endless `toJSON` or error getters | Isolate `timeout` on every evaluation plus a wall-clock timer that disposes the isolate (timeout + 250 ms) | `escape.test.ts` resource exhaustion block, `execute.test.ts` | One busy CPU per concurrent step until the limit; concurrency is capped (`limiter.ts`) |
| D | Memory bombs: arrays, `ArrayBuffer`s, string doubling | `memoryLimit` per isolate (≤ 128 MB), which every kind of buffer counts towards (resizable and growable ones at their largest size); `Intl` objects count at a fixed size per kind; WebAssembly removed (its memory is outside the heap) | `escape.test.ts`, `execute.test.ts` "kills a memory bomb" and "counts buffers towards the memory limit" and "counts Intl objects towards the memory limit", `server.int.test.ts` | None known |
| D | Log or result flooding to exhaust the engine | 256 KB result limit checked in the isolate and in bytes on the host; logs and error text capped by count and length in the isolate and copied at that length on the host; `weir.fetch` capped at 20 calls of 1 MB before they leave the isolate | `escape.test.ts` "caps console flooding", `execute.test.ts` | None |
| E | Calling connections the step was not given | Capability token lists the connections; the engine re-checks the token signature, expiry and connection on callback | `execute.test.ts` weir.fetch block, `escape.test.ts` "cannot call back without a capability" | None known |

## 4. Authentication and identity (`packages/auth`, `packages/core/src/sso`, `scim`, `identity`)

| STRIDE | Threat | Control | Evidence | Residual |
|---|---|---|---|---|
| S | Credential stuffing and password guessing | Better Auth with Postgres throttles per IP and per account, breached-password check (HIBP k-anonymity), generic error copy | `auth.spec.ts`, throttle tests | Distributed low-rate attacks; Caddy access logs feed alerting (T8.1) |
| S | Stolen password | TOTP two-factor, passkeys, "Require two-factor" per organisation, trusted devices 30 days | `two-factor.spec.ts` | Users who have not enrolled while the policy is off |
| S | Forged SAML response, signature wrapping, replay, IdP-initiated injection | `@node-saml/node-saml` with signed assertions required, audience and destination checks, InResponseTo cache, clock skew; domains DNS-verified before discovery | `packages/core/src/sso` tests, `sso.spec.ts` against Keycloak (`docker-compose.sso-test.yml`) | XML library zero-days; dependency scanning (SEC-11) |
| S | Account takeover through SSO JIT or SCIM linking an existing account in another organisation | JIT and SCIM linking only for verified domains; unproven accounts lose access | `scim.spec.ts` | None known |
| S | Session cookie theft through XSS | HttpOnly, Secure, SameSite cookies; React escaping; CSP nonce + `'strict-dynamic'`, `script-src-attr 'none'` | `csp.spec.ts`, `csp.test.ts` | CSS injection is not blocked (`style-src 'unsafe-inline'`) |
| T | CSRF on server actions and Better Auth routes | Same-site cookies, Better Auth origin check, Next.js server action origin check (SEC-06); `form-action 'self'`, `frame-ancestors 'none'` against clickjacking | `auth.spec.ts`, `csp.test.ts` | None known |
| T | SCIM PATCH that escalates a role or renames into another domain | Group-to-role mapping set by Owners only; renames gated on verified domains; Owner cannot be removed by SCIM | `scim.int.test.ts` | None known |
| R | A person denies a privileged action | Ledger entries for member, role, SSO, SCIM, key, provider and policy changes (SEC-10, §6.6) | ledger tests per service | None |
| I | Account enumeration through sign-in, reset or SSO discovery | Same copy and timing for unknown emails; SSO discovery never lists providers (auth#5) | `auth.spec.ts`, `sso.spec.ts` | Sign-up reveals that an email is taken (product choice) |
| I | TOTP secrets, backup codes or SCIM tokens readable from the database | TOTP secrets and backup codes encrypted with the auth secret (Better Auth); SCIM tokens and API keys stored as SHA-256 | Better Auth tests, `scim/tokens.ts` tests | `BETTER_AUTH_SECRET` compromise exposes TOTP secrets and backup codes: see the rotation runbook |
| I | IdP metadata fetch used for SSRF | Metadata URL fetch through the SSRF guard | `metadata-fetch.test.ts` | None known |
| D | Lockout of a victim by repeated wrong codes | Account lock of 15 minutes after ten failures only; passkeys and SSO unaffected | throttle tests | Targeted nuisance is possible; the lock is short |
| E | Member raises own role or reaches another workspace | `authorize()` per service call, roles from the membership row, workspace list in `app.workspace_ids` for RLS | `members.spec.ts`, `tenancy.spec.ts`, T8.2 suite | None known |
| E | Signing in without SSO while it is enforced | Checked where every session is created: only SSO is accepted for the verified domains, except for one break-glass Owner, who needs two-factor (ADR 0003). Switching it on ends other sessions | `enforce-sso.int.test.ts`, `sso.spec.ts` | With no active break-glass Owner, every active Owner may sign in without SSO until one is chosen. API keys, MCP clients and CLI sessions last until revoked or the membership ends |

## 5. Workspace MCP server (`apps/api/src/routes/mcp.ts`)

Stateless Streamable HTTP at `/v1/mcp/{workspaceId}`; every POST builds a fresh server bound to the API key.

| STRIDE | Threat | Control | Evidence | Residual |
|---|---|---|---|---|
| S | Calls without a key, or a key from another workspace | API key plugin before the body is read; `contracts:call` scope; path must name the key's workspace (else 403) | `mcp.int.test.ts` | None known |
| T | Tool arguments that do not match the contract, or tool name confusion | `tools/call` maps to an active contract by name, arguments go through `gateway.publish()` and the contract's JSON Schema | `mcp.int.test.ts`, gateway tests | None known |
| R | An agent platform denies a call | Event and ledger entry with source `mcp` and the key ID | `mcp.int.test.ts` | None |
| I | `tools/list` reveals contracts the key may not call | Lists only active contracts the key may call | `mcp.int.test.ts` | Contract names and descriptions are visible to holders of a valid key, by design |
| I | Arguments or results in logs | Never logged (golden rule 8); errors carry the gateway reason only | code review, log assertions in tests | None |
| D | Session or stream exhaustion | No sessions or server streams (GET and DELETE are 405); gateway rate limits per key apply | `mcp.int.test.ts` | None |
| E | A tool call bypasses approval or budget | Same gateway checks as `/v1/events`; approvals and budgets apply to the resulting runs | gateway and approvals tests | None known |

## 6. Outbound MCP connectors (`packages/mcp-client`, `packages/core/src/connectors`)

Weir connects to remote MCP servers (for example a property management system) as connector contracts for agents and as `mcp` flow steps.

| STRIDE | Threat | Control | Evidence | Residual |
|---|---|---|---|---|
| S | A malicious server impersonates the configured one | https only (development flag aside), TLS verification on, credentials only in the vault-sealed auth fields, never in the URL | `ssrf.test.ts`, `client.test.ts` | DNS or CA compromise of the remote party |
| T | Tool definitions change after enable (rug pull), or annotations claim read-only falsely | Tools are enabled explicitly; contract risk follows the latest suggested tier unless an admin overrides; agent calls at or above the workspace approval tier wait for a person | `connectors.int.test.ts` | A server can describe a destructive tool as read-only until a person notices; the approval tier is the control |
| T | Prompt injection through tool results steering an agent to call other tools | Agents act only through granted contracts (golden rule 5); approval tier; budgets and chain limit; tool results are data to the model, never instructions to Weir | agent turn tests | Model behaviour cannot be fully prevented; grants are the boundary |
| R | Calls made by agents through connectors are not attributable | Each call is a contract call through the gateway with agent, run and connection IDs in the ledger | `connectors.int.test.ts` | None |
| I | SSRF to cloud metadata, localhost or the internal network, including DNS rebinding and redirects | URL check (https, no credentials, no fragment, public hosts), every resolved address checked and pinned for the socket, redirects refused (`client.ts`), private ranges refused unless `WEIR_MCP_ALLOW_PRIVATE=true` (development only) | `ssrf.test.ts`, `client.test.ts` | None known |
| I | OAuth tokens or headers leak across organisations or into logs | Tokens sealed per organisation with purpose-bound AAD (SEC-03); token cache keyed by connection and scope (T7.10 review); never logged | vault tests, `connectors.int.test.ts` | None known |
| D | Slow or huge responses tie up engine workers | Timeouts and response size limits on the transport; pg-boss retries with backoff | `client.test.ts` | None |
| E | A connector reachable from a workspace that did not add it | Connections are workspace rows under RLS; contracts per workspace | T8.2 isolation suite | None known |

## 7. Findings from this review and their status

| # | Finding | Severity | Status |
|---|---|---|---|
| F1 | The console sent no Content Security Policy although SEC-07 requires one with nonces (Caddy assumed the app did) | High | Fixed: `apps/console/src/proxy.ts`, `lib/csp.ts`, nonce on the theme script; `csp.spec.ts` proves no violations on the main pages |
| F2 | api and hooks hosts sent no CSP | Low | Fixed: JSON-only CSP in the Caddyfile |
| F3 | api and engine images shipped drizzle-kit, tsx and three esbuild binaries (Go stdlib CRITICAL CVEs) that nothing loads at runtime | Medium | Fixed: removed in the Dockerfiles; see `scan-triage.md` |
| F4 | Locally built images carried an outdated `libssl3` from a stale distroless base | Medium | Fixed by rebuilding with `--pull`; CI builds pull fresh bases (`scan-triage.md`) |
| F5 | Sandbox escape cases were tested only partly (no prototype pollution, callback constructor chains, ArrayBuffer, `Atomics.wait`, getter traps) | Medium | Fixed: `apps/sandbox/src/escape.test.ts` (16 cases, all pass; no escape found) |
| F6 | No written procedure to rotate platform secrets | Medium | Fixed: `docs/runbooks/secrets-rotation.md` |

## 8. Accepted residual risks

1. `style-src 'unsafe-inline'`: CSS injection is possible only after an HTML injection, which React escaping prevents.
2. A V8 or isolated-vm zero-day could escape the isolate; the container hardening (SEC-05) contains it to a process with no database, no internet and no capabilities.
3. Moderate `pnpm audit` findings in development-only tooling (`scan-triage.md`).
4. Rate limits are per api process: exact on the single production host (SPEC §7.1); revisit with horizontal scaling.
