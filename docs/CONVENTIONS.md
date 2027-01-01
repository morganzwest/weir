# Weir engineering conventions

These rules apply to every package and every PR. CI enforces most of them; reviewers enforce the rest. If a rule blocks good work, change the rule in a PR first, then the code.

## 1. Stack (pinned in Phase 0, upgraded deliberately)

| Area | Choice |
|---|---|
| Runtime | Node.js 24 LTS, TypeScript 5.x `strict` |
| Package manager | pnpm (workspace), Turborepo |
| Console | Next.js App Router (latest stable at P0), React 19, Tailwind CSS v4, shadcn/ui, lucide-react, `@xyflow/react`, TanStack Query and Table, react-hook-form, zod, sonner, cmdk, CodeMirror 6 |
| API | Fastify 5, `fastify-type-provider-zod`, `@fastify/sensible` |
| Engine | pg-boss (latest major), own durable step layer |
| Sandbox | isolated-vm, esbuild (transform only) |
| Database | PostgreSQL 16, pgvector, pgcrypto, Drizzle ORM and drizzle-kit |
| Auth | Better Auth (organization, two-factor, passkey, SSO plugins; SCIM per Phase 7 spike) |
| LLM | Own adapters over `@anthropic-ai/sdk`, `openai`, `@google/genai`, `@mistralai/mistralai` |
| Validation | zod everywhere at boundaries; JSON Schema (Ajv 2020) for contracts |
| Observability | OpenTelemetry SDK for Node, pino logs with trace context, OTel Collector |
| Tests | Vitest, Testcontainers (Postgres), Playwright, axe-core |
| Lint and format | Biome (lint + format), dependency-cruiser for boundaries, knip for dead code |
| Infra | Docker, Docker Compose, Caddy on one Linux VM (any provider, ADR 0002; live host in `infra/README.md`), Terraform (AWS reference: EC2, EBS, S3, KMS, IAM, SSM) |

## 2. Repository boundaries

```
apps/console        may import: ui, core, schemas, auth, providers, telemetry   (providers: key test calls only)
apps/api            may import: core, gateway, schemas, auth, providers, telemetry   (db only via core and gateway)
apps/engine         may import: core, engine, gateway, providers, knowledge, schemas, telemetry
apps/sandbox        may import: schemas, telemetry   (nothing with DB access)
packages/schemas    imports no other workspace package
packages/telemetry  imports no other workspace package
packages/db         may import: schemas, telemetry; the only package that creates Postgres clients
packages/ledger     may import: db, schemas, telemetry
packages/gateway    may import: db, ledger, schemas, telemetry   (never core)
packages/auth       may import: db, schemas, telemetry   (never core)
packages/providers  may import: schemas, telemetry
packages/knowledge  may import: db, providers, schemas, telemetry
packages/core       domain services; may import db, schemas, ledger, gateway, telemetry, vault and @weir/auth/authz only
packages/engine     may import: db, ledger, gateway, providers, knowledge, schemas, telemetry, vault
packages/vault      secrets at rest (SEC-03, ADR 0002); imports no other workspace package
packages/ui         presentational components; may import schemas only; no data fetching
```
Every package may also use `@weir/config` (tooling) and, in test files only, `@weir/testing`. dependency-cruiser (`.dependency-cruiser.cjs`) fails CI on any other edge.

## 3. TypeScript

- `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`.
- No `any`. Use `unknown` and narrow. `// @ts-expect-error` needs a linked issue.
- Prefer `type` for unions and data shapes, `interface` for objects implemented by classes or adapters.
- Domain IDs are branded: `type RunId = string & { __brand: 'RunId' }`, created only by `newId('run')` or `parseId('run', s)`.
- Never use `enum`. Use `as const` objects or string unions.
- Dates: `Date` only at edges; domain and DB use ISO strings or `Temporal` once stable. Always UTC.
- Money: integer pence (`costPence`) in storage and maths; format with `Intl.NumberFormat('en-GB', { style: 'currency', currency })`. Model cost is stored in micro-pence to avoid rounding drift, summed, then rounded for display.

## 4. Naming

| Thing | Style | Example |
|---|---|---|
| Files | kebab-case | `run-advance.ts` |
| React components | PascalCase file and export | `RunTimeline.tsx` |
| Functions, variables | camelCase, verb first for functions | `publishEvent`, `computeNextNode` |
| DB tables and columns | snake_case, plural tables | `flow_versions.definition_hash` |
| Event names | lower dot case | `guest.checkin.early_request` |
| Ledger types | `noun.verb` past tense | `approval.granted` |
| Queues | `noun.verb` | `run.advance` |
| Env vars | SCREAMING_SNAKE with app prefix | `ENGINE_CONCURRENCY` |

## 5. Errors and results

- Domain services throw typed errors extending `WeirError { code, httpStatus, detail, cause? }` (`NotFound`, `Forbidden`, `Conflict`, `ValidationFailed`, `GatewayBlocked`, `ProviderError`, `SandboxError`).
- API maps them to RFC 9457 problem details in one Fastify error handler. Server actions map them to `{ ok: false, error }` for forms.
- Never swallow errors. Catch only to add context (`new X(..., { cause })`) or to convert to a domain outcome (for example a failed step attempt).
- User-facing messages say what happened and what to do, in British English, sentence case, no jargon codes.

## 6. Database rules

- All access goes through `withTenant(ctx, async (tx) => ...)`. It opens a transaction and sets `app.org_id`, `app.workspace_ids`, `app.user_id`. No query outside it except auth tables handled by Better Auth and the pg-boss schema.
- Migrations: drizzle-kit generates SQL; hand-edit for RLS, functions, triggers, indexes. One migration per PR touching schema. Never edit a merged migration.
- Every tenant table ships with: RLS enabled and forced, `select/insert/update/delete` policies, an index starting with `org_id` or `workspace_id`.
- JSONB columns get a zod schema in `packages/schemas` and are parsed on read at the service boundary.
- Writes that must appear together (event + ledger + queue job) happen in one transaction. pg-boss `send` uses the same connection (pass `db` option) so jobs commit atomically with state.
- Ledger writes only via `ledger.append(tx, entry)` which calls the `ledger_append` SQL function.
- Pagination is cursor based on `(ts, id)`; never `OFFSET` on large tables.

## 7. Engine rules

- A step handler is a pure function of `(node, runContext, deps)` returning `StepOutcome = { kind: 'completed', output } | { kind: 'waiting', reason } | { kind: 'failed', error, retryable }`.
- Handlers never write to the DB directly; the advancer persists outcomes. This keeps memoisation correct.
- Side-effecting handlers receive `idempotencyKey = runId:nodeId:firstAttempt` and must pass it to the connector. Automatic retries share it; a manual retry gets a new one (ADR 0007).
- Every handler is wrapped in an OTel span `step <type>` with attributes `weir.run_id`, `weir.step_id`, `weir.node_type`, `weir.attempt`.
- Time is injected (`deps.clock`) so tests can fast-forward. No `Date.now()` in engine code.
- Randomness is injected (`deps.random`) for jitter.

## 8. API and server actions

- Every route declares `schema: { params, querystring, body, response }` with zod. Responses never leak internal fields (secret hashes, encrypted blobs, other tenants).
- Authorisation is checked in the service, not only the route: `authorize(ctx, 'flows:publish')`.
- Idempotent POSTs accept `Idempotency-Key`.
- Server actions live in `apps/console/src/actions/<area>.ts`, start with `'use server'`, validate input with zod, call a core service, `revalidateTag` on success.

## 9. Frontend architecture

- Server components fetch initial data through `core` services with the session context. Client components subscribe to `/v1/stream` via `useLiveTopic(topic)` and patch TanStack Query caches.
- Route map mirrors the prototype: `/[org]/[ws]/overview`, `/events`, `/runs`, `/runs/[id]`, `/approvals`, `/flows`, `/flows/[id]`, `/agents`, `/agents/[id]`, `/contracts`, `/contracts/[id]`, `/knowledge`, `/ledger`, `/guardrails`, `/developers`, `/settings/[tab]`. Auth under `/(auth)/sign-in`, `/two-factor`, `/setup`, `/forgot-password`.
- Forms: react-hook-form + zodResolver, the same zod schema as the server action. Errors inline under fields, focus the first invalid field.
- Long lists: TanStack Table with virtualisation over 200 rows.
- No global state library. URL search params for filters (shareable), TanStack Query for server state, `useReducer` for the builder (with undo stack).

## 10. Styling and UI system

### 10.1 Tokens
Use shadcn/ui CSS variables with the Weir light and Weir dark sets (from the approved console mockup in `.mockups/weir-brand/`) in `packages/ui/src/styles/globals.css`, and the Weir tokens in `packages/ui/src/styles/tokens.css`. `styles/contrast.test.ts` holds every pair to WCAG AA (4.5:1 text, 3:1 UI); add a pair there when you add a token.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--background` / `--card` / `--border` | `#F1F2F4` / `#FFFFFF` / `#CDD1D8` | `#16181D` / `#1E2127` / `#2C3038` | Ground, cards, dividers |
| `--primary` / `--primary-foreground` | Carbon `#16181D` / Lime `#C6F432` | Lime `#C6F432` / Carbon `#16181D` | Primary buttons |
| `--ring` | Olive `#5C7A00` | Lime `#C6F432` | Focus rings |
| `--agent` / `--agent-bg` | `#2A4BD7` / `#E3E8FB` | `#9DB1FF` / `#232B4D` | Anything an agent did or owns |
| `--success` / `--success-bg` | `#3F5500` / `#E9F5C4` | `#D4FA5A` / `#2A3313` | Completed, accepted, verified |
| `--warning` / `--warning-bg` | `#8A4B00` / `#FCEBCB` | `#F5C451` / `#3A2E14` | Waiting, retrying, medium risk |
| `--danger` / `--danger-bg` | `#A3123F` / `#FBE1EC` | `#FF8FBF` / `#3A1B2A` | Failed, blocked, high risk |
| `--info` / `--info-bg` | `#2A4BD7` / `#E3E8FB` | `#9DB1FF` / `#232B4D` | Running, informative alerts |
| `--approval` / `--approval-bg`, `--ember` | `#A8381C` / `#FFE6DE`, Ember `#FF7A59` | `#FF9C82` / `#3A231D`, `#FF7A59` | Approvals waiting on a person (badges, sidebar count) |
| `--nav-current*`, `--logo-*`, `--live`, `--code-*`, `--chart-1..5` | | | Selected nav block, logo, live dot, code highlighting, dataviz |
| Node category fills | trigger neutral, action olive, code amber, agent blue, control violet, human ember, emit teal | | Flow canvas and timelines |

Radius 10 px for controls (`rounded-md`), 14 px for cards and dialogs (`rounded-xl`); badges are full pills. Fonts (self-hosted with `next/font/local` from `@fontsource`): Hanken Grotesk for interface and body (`font-sans`), Bricolage Grotesque for headings (`font-heading`, applied to `h1` and `h2`), Space Mono for IDs, event names and code (`font-mono`). Base size 14 px in the console, 16 px inputs on touch devices. Theme: Light, Dark or System; System follows `prefers-color-scheme` and is Weir dark when the browser reports none. The logo is `WeirLogo` (`packages/ui`), never redrawn by hand.

### 10.2 Component rules
- Use shadcn primitives (`Button`, `Input`, `Select`, `Dialog`, `Sheet`, `DropdownMenu`, `Tabs`, `Table`, `Badge`, `Card`, `Command`, `Tooltip`, `Switch`, `Checkbox`, `Progress`, `Alert`, `Sonner`). Do not restyle primitives inline; extend with `cva` variants in `packages/ui`.
- Weir components in `packages/ui/src/weir/`: `StatusBadge`, `RiskBadge`, `SourceLabel`, `KpiCard`, `EmptyState`, `PageHeader`, `JsonView`, `HashText`, `CausationTree`, `StepTimeline`, `ChainTrace`, `LiveDot`, `WeirLogo`. Status-to-style mapping lives in one place (`status-map.ts`).
- Status is never conveyed by colour alone: every badge has an icon and a word.
- Touch targets ≥ 44 px on mobile; visible focus ring on every interactive element.
- Destructive actions: confirmation dialog stating the consequence; irreversible ones need typed confirmation.
- Empty states: icon, one-line title, one sentence of help, a primary action.
- Loading: skeletons shaped like the content; never spinners for full pages.
- Live updates: new rows flash once (`animate-flash`), counters update in place; never reorder rows under the pointer.
- Motion respects `prefers-reduced-motion`.

### 10.3 Copy
- British English. Sentence case for labels, headings and buttons.
- No em dashes in UI copy. Use commas, colons or full stops.
- Buttons are verbs: "Publish v8", "Retry from failed step", "Approve".
- Explain consequences in confirmations: what changes, what does not, whether it can be undone.
- Numbers: `en-GB` formatting, units always shown, times `HH:mm:ss` in tables, relative times in lists.

## 11. Testing

| Layer | Tool | Required for |
|---|---|---|
| Unit | Vitest | Every pure function: gateway checks, validators, template evaluator, hash, next-node, code generator, diff |
| Integration | Vitest + Testcontainers Postgres | Every service method, RLS policies, migrations, ledger functions, engine advancement with fake clock |
| Contract | Vitest + Fastify inject | Every API route: auth, scopes, validation, problem details |
| E2E | Playwright | The release-gate journeys in SPEC §12, plus each page's primary action |
| Accessibility | axe-core in Playwright | Every page, light and dark |
| Load | k6 | Gateway and engine NFRs (Phase 8) |

- Coverage gates: `packages/core`, `packages/engine`, `packages/ledger`, `packages/gateway` ≥ 85% lines; others ≥ 60%.
- Tests name behaviour: `it('blocks an agent calling a contract it is not granted')`.
- Fixtures via factories in `packages/testing` (`makeOrg`, `makeWorkspace`, `makeAgent`, `publishFlow`), never hand-written SQL in tests.
- Each tenant-scoped service has an isolation test that seeds two tenants and asserts cross-tenant reads return nothing.

## 12. Observability

- Every inbound request, job and outbound call has a span. Propagate `traceparent` through pg-boss job data and the sandbox request.
- Span and log attributes: `weir.org_id`, `weir.workspace_id`, `weir.correlation_id`, `weir.run_id`, `weir.event_id`. Never PII.
- Logs: pino JSON, levels `debug|info|warn|error`; `info` for state transitions, `warn` for retries, `error` for failures with `err` serialised.
- Metrics: `weir_events_total{status}`, `weir_gateway_duration_ms`, `weir_runs_active`, `weir_step_duration_ms{type}`, `weir_step_retries_total`, `weir_agent_tokens_total{provider,model}`, `weir_agent_cost_pence_total`, `weir_queue_depth{queue}`.

## 13. Git, PRs and commits

- Trunk-based. Branch per task: `t-<task id>-<slug>` (for example `t-2.4-run-advance`).
- Conventional Commits: `feat(engine): memoised step replay (FR-71)`. Reference requirement IDs.
- PR template: summary, task ID, requirement IDs, screenshots for UI, test evidence, migration notes, rollback plan.
- A PR does one task. If it grows past ~600 changed lines (excluding generated files), split it.
- CI must be green: typecheck, Biome, dependency-cruiser, knip, unit, integration, contract, build, Playwright smoke.
- Squash merge. Main is always deployable.

## 14. Security hygiene

- No secrets in code, tests or logs. `.env.example` documents every variable.
- `pnpm audit` and Trivy container scan in CI; fail on critical.
- Validate every external input with zod or Ajv before use.
- Constant-time comparisons for secrets and signatures.
- Never render user or agent text as HTML. Markdown rendering uses a sanitiser with an allow-list.
