# Weir build plan

How to build Weir end to end, as small reviewed tasks, with Claude Code doing most of the typing and you reviewing every PR. Read with `SPEC.md` (what) and `docs/CONVENTIONS.md` (how).

**Shape of the work:** 9 phases, 69 tasks, built as vertical slices. Every phase ends with something you can click through, deploy and demo. Slice 1 (an event reaches the ledger and the console live) lands by the end of Phase 1; the playground journey from the prototype works end to end by the end of Phase 4.

---

## 0. Working method

### 0.1 One task, one branch, one PR
1. Open a Claude Code session in the repo root (it reads `CLAUDE.md`).
2. Paste the task prompt (template in §0.3) with the task ID.
3. Claude restates acceptance criteria, writes tests first for domain logic, implements, runs `pnpm check`.
4. You review the diff against the task card and the Definition of Done, run the demo step, merge (squash).
5. CI deploys `main` to staging automatically; production deploys are manual tags (`v0.x.y`).

### 0.2 Definition of Done (every task)
- [ ] Acceptance criteria in the task card all met and demonstrated.
- [ ] Tests added at the layers the task lists; `pnpm check` green.
- [ ] New tenant tables have RLS + isolation test; new events of state write the ledger.
- [ ] No new `any`, no PII in logs, no secrets in code.
- [ ] UI: light and dark, 360 px and 1440 px, keyboard path, axe clean, copy matches prototype.
- [ ] Migration reviewed by hand, reversible or with a rollback note.
- [ ] PR description complete; screenshots for UI.

### 0.3 Task prompt template for Claude Code
```
Task <ID>: <title>
Read CLAUDE.md, then SPEC.md sections <list>, then docs/BUILD_PLAN.md task <ID>.
1. Restate the acceptance criteria as a checklist.
2. List the files you will create or change. Ask if anything outside the task's file list is needed.
3. Write failing tests first for <units>. Then implement.
4. Run pnpm check and fix everything.
5. Summarise what changed, how to demo it, and anything you were unsure about.
Do not start any other task.
```

### 0.4 Task card format used below
`ID · Title` then **Goal**, **Files**, **Steps**, **Accept**, **Tests**, **Deps**, **Size** (S ≤ half a day, M ≤ 1.5 days, L ≤ 3 days with Claude Code; split anything bigger).

---

## 1. Decision record

| # | Decision | Choice | Consequence |
|---|---|---|---|
| D1 | Language | TypeScript everywhere | Shared zod schemas and types from DB to UI to SDK |
| D2 | Console | Next.js App Router + shadcn/ui | Server components for first paint, SSE for live |
| D3 | Database | Postgres 16 in Docker (dev and prod) | Same image everywhere; we own backups |
| D4 | Hosting | Single EC2, Docker Compose + Caddy | Lowest cost and moving parts; single point of failure (see R1) |
| D5 | DB placement | Same EC2 as the app | DB on its own EBS volume, WAL-G to S3, memory limits per container |
| D6 | Engine | Own durable layer on pg-boss | pg-boss gives queues, retries, delays, cron, singletons; we own steps, waits, approvals, memoisation |
| D7 | Sandbox | isolated-vm in its own container | Fast cold starts, strict memory and time limits, no network |
| D8 | Auth | Better Auth, self-hosted | Orgs, 2FA, passkeys, SAML SSO in our DB; SCIM confirmed by spike T7.1 |
| D9 | Repo | pnpm + Turborepo monorepo | One CI, cached builds, enforced boundaries |
| D10 | ORM | Drizzle | SQL-first; raw SQL for RLS, functions, SKIP LOCKED |
| D11 | LLM | Own adapters on official SDKs | Full control of tool calling and errors; more code per provider |
| D12 | Realtime | Postgres NOTIFY to SSE from `api` | No extra service; one LISTEN connection per api instance |
| D13 | Order | Vertical slices | Value and integration risk surface early |
| D14 | Team | You + Claude Code, PR per task | Tasks sized for single sessions |
| D15 | v1 scope adds | OpenTelemetry, SAML SSO, SCIM | Stripe, SDK/CLI and MCP OAuth follow in v1.1 |

---

## 2. Target repository

```
weir/
  apps/
    web/                     Next.js console
      src/app/(auth)/…       sign-in, two-factor, sign-up, forgot-password
      src/app/[org]/[ws]/…   overview, events, runs, approvals, flows, agents, contracts, knowledge, ledger, guardrails, developers, settings
      src/actions/…          server actions per area
      src/hooks/use-live-topic.ts
      src/lib/session.ts     getTenantContext()
    api/
      src/server.ts          Fastify bootstrap, OTel, error handler
      src/routes/v1/…        events, contracts, runs, approvals, ledger, stream
      src/routes/hooks.ts    inbound webhooks
      src/routes/mcp.ts      MCP Streamable HTTP
      src/routes/scim.ts
      src/sse/hub.ts         LISTEN + fan-out
    engine/
      src/main.ts            pg-boss boot, queue registration, graceful shutdown
      src/workers/…          run-start, run-advance, run-timeout, wait-timeout, agent-turn, schedule-tick, knowledge-ingest, retention-sweep, approval-sla
    sandbox/
      src/server.ts          POST /execute
      src/isolate.ts
  packages/
    db/ schemas/ core/ gateway/ engine/ ledger/ providers/ knowledge/ auth/ ui/ telemetry/ testing/ config/
  infra/
    compose/docker-compose.yml, docker-compose.dev.yml, Caddyfile, .env.example
    postgres/Dockerfile (pgvector + wal-g), init/00-roles.sql
    terraform/ (vpc, ec2, ebs, s3, kms, iam, ssm, route53)
    scripts/ deploy.sh, restore-drill.sh
  docs/ BUILD_PLAN.md, CONVENTIONS.md, adr/
  SPEC.md  CLAUDE.md  turbo.json  pnpm-workspace.yaml  biome.json  .dependency-cruiser.cjs
```

---

## 3. Reference implementations (copy these shapes)

These skeletons fix the hardest contracts early so every later task builds on the same patterns. Claude Code should implement them faithfully in the task that names them.

### 3.1 Tenant context and RLS (`packages/db`)
```ts
// packages/db/src/tenant.ts
export interface TenantCtx { orgId: OrgId; workspaceIds: WorkspaceId[]; userId?: UserId; actor: Actor }

export async function withTenant<T>(ctx: TenantCtx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${ctx.orgId}, true),
                                set_config('app.workspace_ids', ${ctx.workspaceIds.join(',')}, true),
                                set_config('app.user_id', ${ctx.userId ?? ''}, true)`);
    return fn(tx);
  });
}
```
```sql
-- migration template for every workspace table
alter table runs enable row level security;
alter table runs force row level security;
create policy runs_tenant on runs
  using (org_id = current_setting('app.org_id', true)
         and workspace_id = any (string_to_array(current_setting('app.workspace_ids', true), ',')))
  with check (org_id = current_setting('app.org_id', true)
         and workspace_id = any (string_to_array(current_setting('app.workspace_ids', true), ',')));
grant select, insert, update, delete on runs to weir_app;
```

### 3.2 Ledger (`packages/ledger` + SQL)
```sql
create function ledger_append(p_org text, p_ws text, p_type text, p_actor jsonb, p_subject jsonb,
  p_corr text, p_summary text, p_payload jsonb, p_payload_hash text)
returns ledger_entries language plpgsql security definer set search_path = public as $$
declare v_prev text; v_seq bigint; v_ts timestamptz := clock_timestamp(); v_row ledger_entries;
begin
  perform pg_advisory_xact_lock(hashtext('ledger:' || p_ws));
  select hash, seq into v_prev, v_seq from ledger_entries where workspace_id = p_ws order by seq desc limit 1;
  v_prev := coalesce(v_prev, repeat('0', 64)); v_seq := coalesce(v_seq, 0) + 1;
  insert into ledger_entries (org_id, workspace_id, seq, ts, type, actor, subject, correlation_id, summary, payload, payload_hash, prev_hash, hash)
  values (p_org, p_ws, v_seq, v_ts, p_type, p_actor, p_subject, p_corr, p_summary, p_payload, p_payload_hash, v_prev,
    encode(digest(v_prev || '|' || v_seq || '|' || (extract(epoch from v_ts) * 1000)::bigint || '|' || p_type || '|' || (p_subject->>'id') || '|' || p_payload_hash, 'sha256'), 'hex'))
  returning * into v_row;
  return v_row;
end $$;
revoke update, delete on ledger_entries from weir_app;
-- ledger_redact(p_ws, p_seqs bigint[], p_reason, p_actor) is the only function allowed to replace payload; it keeps payload_hash and sets redacted = true.
```
```ts
// packages/ledger/src/append.ts
export async function append(tx: Tx, ctx: TenantCtx, e: LedgerInput) {
  const payloadHash = sha256Hex(canonicalize(e.payload ?? {}));   // RFC 8785
  const [row] = await tx.execute(sql`select * from ledger_append(${ctx.orgId}, ${e.workspaceId}, ${e.type},
    ${e.actor}, ${e.subject}, ${e.correlationId}, ${e.summary}, ${e.payload}, ${payloadHash})`);
  return row;
}
```

### 3.3 Gateway (`packages/gateway`)
```ts
export async function publish(ctx: TenantCtx, input: PublishInput, deps: GatewayDeps): Promise<PublishResult> {
  return withTenant(ctx, async (tx) => {
    const pol = await deps.policies.get(tx, input.workspaceId);
    const contract = await deps.contracts.findActiveByName(tx, input.workspaceId, input.name);
    const checks: Check[] = [];
    const run = async (k: CheckName, fn: () => Promise<CheckResult>) => {
      if (checks.some((c) => c.ok === false)) return checks.push({ k, ok: null, d: 'Skipped' });
      checks.push({ k, ...(await fn()) });
    };
    await run('Authentication', () => checkAuth(input.source));
    await run('Schema', () => checkSchema(contract, input.data));
    await run('Permission', () => checkPermission(tx, input.source, contract));
    await run('Budget', () => checkBudget(tx, input.source, deps.clock));
    await run('Rate limit', () => checkRate(tx, input.workspaceId, pol, deps.clock));
    await run('Hop limit', () => checkHops(input.hop, pol));
    await run('Agent chain', () => checkAgentChain(tx, input.correlationId, input.source, pol));
    await run('Idempotency', () => checkIdempotency(tx, input, pol, deps.clock));
    const blocked = checks.find((c) => c.ok === false);
    const evt = await deps.events.insert(tx, { ...input, status: blocked ? 'blocked' : 'accepted', reason: blocked?.d ?? null, checks, contract });
    await ledger.append(tx, ctx, eventLedgerEntry(evt));
    if (!blocked) await deps.router.route(tx, evt);   // enqueues run.start, agent.turn, resumes waits (same tx)
    await tx.execute(sql`select pg_notify(${'ws:' + evt.workspaceId}, ${JSON.stringify({ t: 'event', id: evt.id })})`);
    return { event: evt, checks };
  });
}
```

### 3.4 Run advancement (`packages/engine`)
```ts
export async function advance(runId: RunId, deps: EngineDeps): Promise<void> {
  const plan = await deps.db.tenantForRun(runId, async (tx, ctx) => {
    const run = await deps.runs.lockForUpdateSkipLocked(tx, runId);
    if (!run || run.status !== 'running') return null;
    const node = nodeById(run.snapshot, run.cursor);
    if (!node) { await finish(tx, ctx, run, 'completed', deps); return null; }
    const step = await deps.steps.currentOrStart(tx, run, node, deps.clock.now());
    if (step.status === 'completed') { await moveOn(tx, ctx, run, node, step, deps); return null; } // memoised
    if (node.type === 'approval' || node.type === 'wait') { await park(tx, ctx, run, node, step, deps); return null; }
    if (node.type === 'delay') { await sleep(tx, run, node, step, deps); return null; }
    return { ctx, run, node, step };
  });
  if (!plan) return;
  const outcome = await deps.tracer.span(`step ${plan.node.type}`, attrs(plan), () =>
    handlers[plan.node.type](plan.node, buildRunContext(plan), { ...deps, idempotencyKey: `${plan.run.id}:${plan.node.id}:${plan.step.firstAttempt}` }));
  await deps.db.withTenant(plan.ctx, async (tx) => {
    const run = await deps.runs.lockForUpdate(tx, runId);
    if (run.status !== 'running') return;                       // cancelled meanwhile
    if (outcome.kind === 'completed') { await deps.steps.complete(tx, plan.step, outcome.output); await ledgerStep(tx, plan, outcome); await moveOn(tx, plan.ctx, run, plan.node, plan.step, deps); }
    else if (outcome.kind === 'failed') await retryOrFail(tx, plan, outcome, deps);
  });
}
// moveOn: chooses edge by port (out | true/false | approved/rejected), updates cursor, enqueues run.advance (singletonKey runId) or finishes.
```

### 3.5 SSE hub (`apps/api/src/sse/hub.ts`)
```ts
// One dedicated pg client LISTENs on 'ws:*' channels it has subscribers for.
// Clients: GET /v1/stream?topics=events,runs,approvals&ws=<id>  (session cookie or API key)
// On notify: look up subscribers for that workspace, check topic, write `id:<ledger seq or event id>\nevent:<t>\ndata:<json ids>\n\n`.
// Clients refetch details by ID through TanStack Query (keeps payloads small and permission-checked).
// Heartbeat comment every 15 s; Caddy flush_interval -1 for the stream route.
```

### 3.6 Docker Compose (production skeleton)
```yaml
services:
  caddy:    { image: caddy:2, ports: ["80:80","443:443"], volumes: ["./Caddyfile:/etc/caddy/Caddyfile","caddy_data:/data"], networks: [edge], restart: always }
  web:      { image: ghcr.io/<org>/weir-console:${TAG}, env_file: .env, networks: [edge, internal], deploy: { resources: { limits: { memory: 1g } } }, restart: always }
  api:      { image: ghcr.io/<org>/weir-api:${TAG}, env_file: .env, networks: [edge, internal], deploy: { resources: { limits: { memory: 768m } } }, restart: always }
  engine:   { image: ghcr.io/<org>/weir-engine:${TAG}, env_file: .env, networks: [internal, sandbox_net], deploy: { replicas: 2, resources: { limits: { memory: 1g } } }, stop_grace_period: 60s, restart: always }
  sandbox:  { image: ghcr.io/<org>/weir-sandbox:${TAG}, networks: [sandbox_net], read_only: true, user: "10001", cap_drop: [ALL], security_opt: ["no-new-privileges:true"], deploy: { resources: { limits: { memory: 1g, cpus: "1.0" } } }, restart: always }
  postgres: { image: ghcr.io/<org>/weir-postgres:16, volumes: ["/mnt/pgdata:/var/lib/postgresql/data"], networks: [internal], shm_size: 1g, deploy: { resources: { limits: { memory: 6g } } }, restart: always }
  otel:     { image: otel/opentelemetry-collector-contrib, volumes: ["./otel.yaml:/etc/otelcol-contrib/config.yaml"], networks: [internal], restart: always }
networks: { edge: {}, internal: { internal: true }, sandbox_net: { internal: true } }
volumes: { caddy_data: {} }
```
Note: `internal: true` networks have no outbound internet. `web`, `api` and `engine` need provider and connector egress, so in practice `edge` is attached to `engine` too, or egress goes through a dedicated egress network. Decide in T0.6 and document; `sandbox_net` must stay internal.

### 3.7 Reference EC2
- `m7i.xlarge` (4 vCPU, 16 GB) eu-west-2, Ubuntu 24.04, Docker Engine + compose plugin.
- Root 40 GB gp3; data EBS 200 GB gp3 (3,000 IOPS) mounted at `/mnt/pgdata`, daily EBS snapshots (Data Lifecycle Manager).
- Instance role: S3 (backup bucket), KMS (encrypt/decrypt with tenant-key KEK), SSM (no SSH), ECR or GHCR pull.
- Security group: 80 and 443 in; nothing else. Admin via SSM Session Manager.
- Postgres tuning baseline: `shared_buffers=4GB`, `effective_cache_size=10GB`, `work_mem=32MB`, `maintenance_work_mem=512MB`, `max_connections=150`, `wal_level=replica`, `archive_mode=on`, `archive_command='wal-g wal-push %p'`.

---

## 4. Phases and tasks

### Phase 0 · Foundations (no product features)
Outcome: a repo that builds, tests, lints, runs locally with Docker, deploys an empty stack to a staging EC2 and emits traces.

**T0.1 · Monorepo scaffold** · S
Goal: pnpm workspace, Turborepo pipelines, TypeScript base configs, Biome, dependency-cruiser, knip.
Files: root configs, `packages/config/{tsconfig,biome}`, empty package shells per §2.
Accept: `pnpm check` runs and passes on empty packages; boundary rule from CONVENTIONS §2 fails a deliberate violation.
Tests: a sample unit test in each package. Deps: none.

**T0.2 · Local infrastructure** · S
Goal: `infra/compose/docker-compose.dev.yml` with Postgres 16 + pgvector + pgcrypto, OTel collector, Jaeger (local trace UI); `pnpm dev` starts them and all apps.
Accept: `pnpm dev` from a clean clone gives a reachable DB and Jaeger UI; `.env.example` complete. Deps: T0.1.

**T0.3 · Database package** · M
Goal: Drizzle setup, `weir_owner` and `weir_app` roles (`init/00-roles.sql`), migration runner, `withTenant`, TypeID helpers, `organisations` and `workspaces` tables with RLS.
Files: `packages/db/src/{client,tenant,ids,schema/core}.ts`, first migration.
Accept: RLS denies cross-org reads as `weir_app`; raw client import outside `packages/db` fails lint.
Tests: integration (Testcontainers) for RLS on both tables. Deps: T0.2.

**T0.4 · Telemetry package** · S
Goal: `initTelemetry(serviceName)` (traces, metrics, pino with trace context), context helpers for `weir.*` attributes, redaction of known PII keys in logs.
Accept: a test span from each app appears in Jaeger with service name. Deps: T0.1.

**T0.5 · App shells** · M
Goal: minimal `web` (Next.js, shadcn init with zinc, Geist, tokens from CONVENTIONS §10.1), `api` (Fastify health route, error handler, zod provider), `engine` (pg-boss boot, graceful shutdown), `sandbox` (health route). Dockerfiles (multi-stage, non-root, distroless or slim).
Accept: `docker compose up` locally serves `/health` on each; images under 300 MB except web. Deps: T0.3, T0.4.

**T0.6 · CI/CD and staging** · L
Goal: GitHub Actions (check, build images, push to GHCR, Trivy scan), Terraform for staging EC2 per §3.7, production Compose + Caddyfile, `deploy.sh` via SSM (`docker compose pull && up -d`), WAL-G archive to S3, nightly base backup.
Accept: merging to `main` deploys staging; `https://app.staging.<domain>/health` green; WAL segments appear in S3. Network egress decision documented in `docs/adr/0001-egress.md`.
Deps: T0.5.

**T0.7 · UI kit baseline** · M
Goal: `packages/ui` with shadcn primitives and Weir components stubs (`StatusBadge`, `RiskBadge`, `KpiCard`, `EmptyState`, `PageHeader`, `JsonView`, `HashText`), status map, Storybook-free visual check page `/_ui` in web (dev only).
Accept: `/_ui` shows every component in light and dark; axe clean. Deps: T0.5.

### Phase 1 · Slice 1: an event reaches the ledger and the console, live
Outcome: sign in, see a workspace, send an event via console or API key, watch it appear live with its checks; ledger verifies.

**T1.1 · Better Auth baseline** · M
Goal: Better Auth in `packages/auth` with email and password, organization plugin (orgs, members, roles Owner/Admin/Builder/Approver/Viewer), sessions in Postgres; sign-in, sign-up (single step for now), sign-out pages matching the prototype.
Accept: new user can sign up, gets org + "Production" workspace + Owner membership in one transaction (FR-01). Tests: integration for sign-up transaction; E2E sign-up and sign-in. Deps: P0.

**T1.2 · Tenant context and authorisation** · S
Goal: `getTenantContext()` for web (session, current org and workspace from URL), `authorize(ctx, permission)` with the SPEC §2.1 matrix, `[org]/[ws]` route group with not-found for foreign IDs.
Accept: visiting another org's URL returns 404. Tests: unit for the matrix; E2E for 404. Deps: T1.1.

**T1.3 · App shell** · M
Goal: sidebar (groups and items from the prototype), workspace and org switcher, breadcrumbs, user menu (theme, sign out), command palette shell (pages only), toasts, responsive sidebar.
Accept: matches prototype at 1440 and 360 px; keyboard reachable. Tests: Playwright navigation + axe. Deps: T1.2, T0.7.

**T1.4 · Ledger package and tables** · M
Goal: `ledger_entries` table, `ledger_append`, `ledger_redact` (stub), JCS hashing, `append()`, `verify(workspaceId)` streaming in batches of 5,000.
Accept: 10,000 appends from 20 concurrent transactions give gapless seq and a valid chain. Tests: integration concurrency test; unit for hash formula against fixtures. Deps: T0.3.

**T1.5 · Events table and gateway v1** · M
Goal: `events` and `policies` tables, `gateway.publish()` with Authentication, Hop, Idempotency and Rate checks (others stubbed as pass), ledger write, NOTIFY.
Accept: FR-22 order respected; blocked events stored with reason. Tests: unit per check; integration publish happy path and each block. Deps: T1.4.

**T1.6 · API keys and POST /v1/events** · M
Goal: `api_keys` table (hash + prefix), key auth plugin in api with scopes, `POST /v1/events` returning 202 or 422 problem details with checks.
Accept: curl example from SPEC §8 works; wrong scope 403; revoked key 401. Tests: contract tests for all cases. Deps: T1.5.

**T1.7 · SSE hub and live hook** · M
Goal: api `/v1/stream` with session or key auth, LISTEN fan-out, heartbeat, `Last-Event-ID`; web `useLiveTopic('events')` patching the events query cache.
Accept: event sent by curl appears in an open console within 2 s (NFR-03). Tests: integration for hub fan-out and tenant filtering. Deps: T1.5, T1.3.

**T1.8 · Events page** · L
Goal: events list with filters in URL params, status tabs with counts, pause stream, load more (cursor), send event dialog (name with datalist, JSON payload with validation, send-as human/api), event sheet with Overview (checks table, triggered list placeholder) and Payload tabs.
Accept: parity with prototype Events page minus trace and agents. Tests: Playwright: send, filter, pause, open sheet; axe. Deps: T1.7.

**T1.9 · Ledger page v1** · M
Goal: entries table with search, type groups, pagination; entry sheet with per-entry verification; Verify integrity action with progress and result; export JSON Lines download.
Accept: verification passes on seeded data and fails on a tampered row in a test DB. Tests: E2E verify; integration tamper detection. Deps: T1.4, T1.3.

**Phase 1 demo:** sign up, create API key (temporary admin script until T7.5), send event by curl, watch it arrive, verify the ledger.

### Phase 2 · Slice 2: durable flows run
Outcome: a flow defined in JSON (seeded) runs code, HTTP and record steps with checkpoints and retries; runs are visible live; retry from failure works.

**T2.1 · Flow schemas** · M
Goal: `packages/schemas/src/flow.ts` zod for FlowDefinition and every node cfg (SPEC §6.3), template parser/evaluator (safe, no eval), `nextNode(def, nodeId, port)`.
Tests: unit for every node schema, template paths, missing paths, next-node per port. Deps: P1.

**T2.2 · Flow storage** · M
Goal: `flows`, `flow_versions`, `flow_triggers` tables with RLS; service to create draft, publish (hash definition), list, get version; seed script with the prototype's flows.
Accept: publish increments version and writes `flow.published`. Tests: integration incl. isolation. Deps: T2.1.

**T2.3 · Router** · S
Goal: gateway router finds active flows by trigger (contract, event, webhook) and enqueues `run.start` in the same transaction; creates `runs` row (`queued`) with snapshot.
Tests: integration: one event, two matching flows, two runs, atomic with event. Deps: T2.2, T1.5.

**T2.4 · Engine advancer** · L
Goal: implement §3.4 with `runs` and `steps` tables, pg-boss queues `run.start`, `run.advance` (singleton), `run.timeout`; retries with backoff and jitter (FR-72); finish with ledger; concurrency limit per flow (FR-76).
Accept: crash test: kill worker mid-run, restart, run completes with no step executed twice. Tests: integration with fake clock: happy path, retry then success, retries exhausted, cancel race, memoised resume, concurrency queueing. Deps: T2.3.

**T2.5 · Step handlers: record, http, message** · M
Goal: connector interface `{ get, create, update, delete }` with idempotency key; HTTP handler using stored `connections` (encrypted creds via vault stub); message handler with channel adapters (webchat in v1, others behind interface); PMS connector stub with fixtures.
Tests: unit per handler with fake connector; contract test that idempotency key is forwarded. Deps: T2.4.

**T2.6 · Sandbox service and code handler** · L
Goal: §7.5 protocol; isolated-vm isolate per execution, esbuild transform, captured console, 10 s and 128 MB limits, JSON size cap, capability-scoped `weir.fetch`; engine handler calling it with shared secret.
Accept: infinite loop times out; memory bomb is killed; `require`, `process` and network are unavailable. Tests: integration against the container. Deps: T2.4.

**T2.7 · Emit, condition, delay handlers** · M
Goal: emit publishes through gateway with hop + 1, same correlation, causation = trigger event, `meta.fromRun`; condition per cfg; delay via `startAfter`.
Accept: two seeded flows chain via emit; loop flows stop at hop limit. Tests: integration chain and loop. Deps: T2.4.

**T2.8 · Runs list and run page** · L
Goal: Runs page (tabs with counts, flow filter, search, include test runs) and Run page (header, alerts, KPIs, timeline with mini Gantt, step detail tabs Input/Output/Logs, ledger entries card), live via SSE topic `runs`; actions Cancel, Retry from failed step (memoised flags), Replay on latest version.
Accept: parity with prototype run page except agent tab and trace. Tests: Playwright retry journey; axe. Deps: T2.4, T1.7.

**T2.9 · Causation trace** · M
Goal: `CausationTree` component and service building the tree from events (causation, `meta.fromRun`, `meta.viaTurn`), runs and turns for a correlation; used in event sheet and run page.
Tests: unit for tree building from fixtures. Deps: T2.8.

### Phase 3 · Slice 3: agents trigger processes through contracts
Outcome: Guest Experience agent answers from knowledge and calls contracts; gateway enforces schema and permission; agent steps decide inside flows.

**T3.1 · Contracts** · M
Goal: `contracts`, `contract_versions`; JSON Schema generation from fields (Ajv 2020 compile cache); service for create, new version, deprecate, grant/revoke; gateway Schema and Permission checks become real.
Tests: unit schema generation; integration grant/deny paths; gateway blocks ungranted agent. Deps: P2.

**T3.2 · Contracts UI** · M
Goal: Contracts list and detail tabs (Schema, Access with high-risk confirm, MCP and API exposure, Versions, Recent calls), new contract and new version dialogs with field builder.
Tests: Playwright create contract, new version, grant. Deps: T3.1.

**T3.3 · Vault and provider credentials** · M
Goal: envelope encryption (per-org data key wrapped by KMS; local dev uses a file KEK), `provider_credentials`, Settings > Model providers (connect with test call, rotate, disconnect pausing agents), fallback setting.
Tests: unit for envelope round trip; integration that plaintext is never selectable via services. Deps: P1.

**T3.4 · Provider adapters** · L
Goal: SPEC §7.4 interface; Anthropic, OpenAI, Google, Mistral, Azure OpenAI adapters with tool calling and JSON output; error normalisation; `priced_models` table and cost calc in micro-pence; OTel spans with token attributes.
Accept: recorded fixtures replay for each provider in tests; one live smoke test per provider behind an env flag. Deps: T3.3.

**T3.5 · Agents** · M
Goal: `agents` + join tables; service (create, update with ledger before/after, pause, delete with flow usage warning); Agents list and Agent page (Configuration, Access and knowledge, Activity tabs).
Tests: integration; Playwright model switch persists. Deps: T3.4, T3.1.

**T3.6 · Knowledge ingestion** · L
Goal: `knowledge_sources`, `knowledge_documents`, `knowledge_chunks` (vector(1536) + tsvector, HNSW); upload extraction (txt, md, html; pdf via pdf parser; docx via mammoth), chunker, embeddings through the adapter layer (embedding model per org setting), `knowledge.ingest` worker with progress; Knowledge page with add source, re-index, remove.
Tests: unit chunker; integration ingest of fixtures. Deps: T3.4.

**T3.7 · Retrieval** · M
Goal: hybrid retrieval with RRF, scoped by sources, ACL filter; test retrieval panel; knowledge step handler.
Accept: fixture questions retrieve the expected policy clause in top 3. Tests: integration on fixture corpus. Deps: T3.6.

**T3.8 · Agent runtime: turns** · L
Goal: `agent.turn` worker: build prompt (system prompt, retrieved chunks with citations, conversation history by `conversationId`), PII masking (FR-45), tools from granted contracts, call adapter, publish contract events via gateway (source agent, hop + 1) or reply; `agent_turns` table; Budget check real; ledger `agent.turn`.
Accept: guest early check-in message results in a contract event and a reply; ungranted contract attempt is blocked and the agent replies with the fallback message. Tests: integration with a scripted fake adapter; one recorded-fixture test per provider. Deps: T3.5, T3.7.

**T3.9 · Agent step handler** · M
Goal: agent step with allowed decisions and output schema validation (invalid output = failed attempt), reasoning, retrieved IDs, usage and cost on the step; run page Agent reasoning tab.
Tests: integration decision branching via condition. Deps: T3.8, T2.7.

**T3.10 · Channel inbound and playground** · L
Goal: webchat channel (inbound `guest.message.received` via signed endpoint, outbound replies stored per conversation), agent playground page (chat, guest selector, suggestions, behind-the-scenes trace, tool cards) using the real bus.
Accept: prototype playground early check-in journey works with real models. Tests: Playwright with fake adapter. Deps: T3.8, T2.9.

### Phase 4 · Slice 4: people and agents in the loop
Outcome: approvals, waits and agent-to-agent chains as in the prototype; release-gate journeys 1 to 4 pass.

**T4.1 · Approvals engine** · M
Goal: `approvals` table; approval step parks run, creates approval with recommendation and context, `approval.sla` job; `decide()` atomic (row lock, first wins), resumes run via port; cancel withdraws.
Tests: integration double-decision race; reject path; SLA breach notification. Deps: P3.

**T4.2 · Approvals inbox** · M
Goal: page per prototype (pending and decided, detail with recommendation, context, if approved / if rejected, comment required to reject), live updates, sidebar badge, overview "Needs a person".
Tests: Playwright approve and reject; axe. Deps: T4.1.

**T4.3 · Wait-for-event** · M
Goal: wait step parks with `wait_for`; router resumes matching waiting runs (correlation or data path) in the same transaction as the event; `wait.timeout` fails the step.
Accept: maintenance triage awaits dispatch confirmation from another flow (prototype chain). Tests: integration including "event arrived before wait started". Deps: T4.1.

**T4.4 · Remaining gateway checks** · S
Goal: Agent chain limit, real rate limiting (token bucket in Postgres), budget against today's spend.
Tests: unit and integration per check. Deps: T3.8.

**T4.5 · Notifications** · S
Goal: `notifications` table, producers (approval needed, run failed, guardrail block, SLA breach), bell menu, mark read, links.
Tests: integration producers; Playwright bell. Deps: T4.1.

**T4.6 · Seed the reference tenant** · S
Goal: `pnpm db:seed` builds the NQG demo (workspaces, agents, contracts, flows, knowledge from the prototype) on real services, plus a traffic generator script for demos.
Deps: T4.3.

**Phase 4 demo and gate:** release-gate journeys 1 to 4 in SPEC §12 as Playwright tests against compose.

### Phase 5 · The flow builder
Outcome: builders create, validate, test and publish flows on a canvas identical in behaviour to the prototype.

**T5.1 · Builder state** · M
Goal: `useReducer` builder store with undo and redo (60), draft persistence via server action with `draft_revision` concurrency (FR-65), dirty tracking, keyboard shortcuts.
Tests: unit reducer (add, delete, connect replaces port, move, undo, redo). Deps: P4.

**T5.2 · Canvas** · L
Goal: React Flow custom nodes (header, type label, summary, live badge), ports per type with labels, custom edges with branch labels and hot animation, pan, zoom, fit, auto-arrange (layered by depth), palette with search, drag and click-to-add after selection, edge selection and delete.
Tests: Playwright: drag node, connect, delete, undo; keyboard select. Deps: T5.1.

**T5.3 · Inspector** · L
Goal: forms per node type (SPEC §6.3) with react-hook-form + zod, trigger contract picker with schema preview, agent picker with provider status, condition upstream-only picker with decision hints, knowledge multi-select, CodeMirror for code with TS highlighting, emit listeners preview, per-step retries.
Tests: unit form schemas; Playwright edit each type. Deps: T5.2.

**T5.4 · Validation** · M
Goal: `validateFlow()` in `packages/engine` implementing FR-64 and FR-34, shared by builder (live issues, node error borders, issues dialog with go-to) and publish service (server-side enforcement).
Tests: unit one case per rule. Deps: T5.3.

**T5.5 · Publish, versions, test run** · M
Goal: publish dialog with diff and change note, version history sheet with restore-to-draft, test run dialog (draft snapshot, never-fail flag, emit dry-run), flow settings dialog, flows list (tabs, search, row menu: open, view runs, duplicate, pause or resume, delete with typed confirm).
Tests: Playwright publish v+1 and test run. Deps: T5.4.

**T5.6 · Code and Definition views** · M
Goal: `generateSdkCode(def)` producing the TypeScript shown in the prototype (branches expanded, loop comments), syntax highlighting, copy; Definition JSON view.
Tests: snapshot tests for every seeded flow. Deps: T5.1.

**T5.7 · Live traffic overlay** · S
Goal: per-node executions and live counts for the last hour from a lightweight aggregate query, refreshed by SSE `runs` topic; toggle.
Deps: T5.2.

### Phase 6 · Governance
Outcome: guardrails, privacy and retention complete; overview dashboard complete.

**T6.1 · Guardrails page** · M
Goal: policy form with validation and confirm on disabling loop detection, `policy.updated` with before/after, agent budgets with inline edit, recent interventions, simulate runaway loop (admin only).
Tests: Playwright save policies; integration loop blocked at new max. Deps: P4.

**T6.2 · DSAR** · L
Goal: subject search across tables (indexed text search on PII fields, not full scans), export (download JSON), redaction via `ledger_redact()` and scrub of events, runs, steps, turns, approvals with typed confirmation; `dsar.redaction` with subject digest.
Accept: verify passes after redaction; redacted fields gone from every table. Tests: integration end to end. Deps: T1.9.

**T6.3 · Retention** · M
Goal: retention tab, nightly `retention.sweep` (payload scrubs past retention, transcripts, legal hold respected), metrics for rows affected.
Tests: integration with fake clock. Deps: T6.2.

**T6.4 · Overview dashboard** · M
Goal: KPIs (events 15 min with delta, active runs, success rate, agent spend vs budget), throughput chart (shadcn chart, accepted vs blocked per minute), needs a person, recent runs, agent activity bars, guardrail interventions, onboarding checklist for empty workspaces.
Tests: Playwright renders with seed and empty states. Deps: P4.

**T6.5 · Command palette complete** · S
Goal: search flows, agents, contracts, runs, events by ID or correlation; actions (send event, new flow, new agent, verify ledger, invite, toggle theme).
Deps: T1.3.

### Phase 7 · Enterprise and developer surface
Outcome: SSO, SCIM, MFA, passkeys, members, MCP, webhooks and developer pages.

**T7.1 · Spike: Better Auth SSO and SCIM** · S
Goal: confirm the SSO (SAML) plugin and SCIM support in the pinned Better Auth version against Microsoft Entra ID test tenant; write `docs/adr/0002-sso-scim.md` choosing plugin or own SCIM endpoints.
Deps: P1.

**T7.2 · Two-factor and passkeys** · M
Goal: TOTP enrolment, recovery codes, OTP screen (6 inputs, paste, recovery mode, trust device 30 days), passkey registration and sign-in, org "require 2FA" enforcement.
Tests: Playwright with a TOTP generator. Deps: T1.1.

**T7.3 · SAML SSO** · L
Goal: per-org SAML configuration (metadata URL or XML), domain discovery on sign-in, JIT provisioning to a default role, enforce SSO option, `sso.updated` ledger.
Tests: integration with a SAML test IdP container. Deps: T7.1.

**T7.4 · SCIM 2.0** · L
Goal: `/scim/v2/Users` and `/Groups` (list, get, create, patch, delete), bearer token per org, group-to-role mapping UI.
Tests: SCIM compliance test suite subset; Entra provisioning manual check. Deps: T7.1.

**T7.5 · Members and invites** · M
Goal: Settings > Members (role select, invite dialog with multi-email validation, resend, remove, reset 2FA), invite acceptance flow, sign-up wizard steps 2 to 4 (org, region, providers, invites).
Tests: Playwright invite and accept. Deps: T7.2.

**T7.6 · Developers: API keys and HTTP API docs** · M
Goal: API keys tab (create with scopes and expiry, show once, revoke), HTTP API tab, OpenAPI generated from route schemas served at `/v1/openapi.json`, remaining v1 routes (runs, approvals, ledger, contracts call).
Tests: contract tests per route. Deps: P4.

**T7.7 · Inbound webhooks** · M
Goal: `webhooks` table, endpoint management UI, HMAC verification (SPEC FR-113), test delivery, received counter.
Tests: contract tests for signature, tolerance, replay. Deps: T7.6.

**T7.8 · MCP server** · L
Goal: `@modelcontextprotocol/sdk` Streamable HTTP at `/mcp/{workspace}`, `tools/list` from active contracts the key may call, `tools/call` through gateway (source `mcp`), MCP tab with config snippet and handshake test.
Accept: Claude Desktop or Claude Code connects and calls `guest_checkin_early_request`; event appears with source MCP. Tests: integration with the SDK client. Deps: T7.6.

**T7.9 · Settings: general, workspaces, billing view, privacy** · M
Goal: remaining Settings tabs per prototype; usage counters job; invoices list (manual records in v1); org export request.
Deps: T7.5.

### Phase 8 · Hardening and launch
Outcome: production on EC2 meeting the release gate.

**T8.1 · Observability dashboards** · M
Goal: OTel collector export to the chosen backend (Grafana Cloud default), dashboards for gateway, engine, queues, providers, Postgres; alerts (queue depth, error rate, failed runs spike, disk 80%, backup age > 26 h).
Deps: P7.

**T8.2 · Tenant isolation suite** · M
Goal: automated test that enumerates every route, server action and service and calls it with a foreign tenant's IDs; direct SQL as `weir_app` across tenants.
Deps: P7.

**T8.3 · Chaos and load** · M
Goal: k6 scripts for NFR-01 and NFR-02; chaos script killing engine containers during 200 concurrent runs; fix findings.
Deps: T8.1.

**T8.4 · Security review** · M
Goal: threat model (STRIDE) for gateway, sandbox, auth, MCP; CSP with nonces; dependency and image scans clean; sandbox escape tests; secrets rotation runbook.
Deps: P7.

**T8.5 · Backup and restore drill** · S
Goal: `restore-drill.sh` restores latest base backup + WAL to a fresh EC2 from Terraform, runs smoke tests, records RTO; schedule monthly.
Deps: T0.6.

**T8.6 · Accessibility and polish pass** · M
Goal: axe on every page in both themes, keyboard-only walkthrough of all release-gate journeys including the canvas, copy review against the prototype.
Deps: P7.

**T8.7 · Production cut-over** · S
Goal: production Terraform apply, DNS, Caddy TLS, seed reference tenant, run release-gate suite against production, tag `v1.0.0`.
Deps: all.

---

## 5. Milestones

| Milestone | Phases | Demo |
|---|---|---|
| M0 Platform ready | 0 | Empty stack deployed to staging with traces |
| M1 Bus and ledger | 1 | curl event appears live; ledger verifies |
| M2 Durable flows | 2 | Seeded flows run, fail, retry, resume after crash |
| M3 Agents act | 3 | Playground: guest message to contract to flow to reply with real models |
| M4 Humans in the loop | 4 | Approvals and agent-to-agent chain; release-gate journeys 1 to 4 |
| M5 Builder | 5 | Build and publish a new flow on the canvas |
| M6 Governance | 6 | DSAR, retention, guardrails, overview |
| M7 Enterprise | 7 | SSO with Entra, SCIM, MCP from Claude |
| M8 Launch | 8 | Release gate passed on production |

With one reviewer and Claude Code working task by task, expect roughly 2 to 3 tasks merged per working day once Phase 0 is done; M4 is the point to reassess pace and scope.

## 6. Risks

| ID | Risk | Mitigation |
|---|---|---|
| R1 | Single EC2 with the database is a single point of failure; noisy neighbours | Separate EBS for data, container memory limits, WAL-G (RPO ≤ 5 min), monthly restore drill; migration path to a dedicated DB instance or RDS documented in ADR before customers beyond NQG |
| R2 | isolated-vm native module and Node version coupling | Pin Node and isolated-vm together, build in the sandbox image, CI test on upgrade; Deno subprocess as fallback ADR |
| R3 | Better Auth SCIM maturity | T7.1 spike; own SCIM endpoints if needed |
| R4 | LLM nondeterminism breaks tests | Fake adapter for logic tests, recorded fixtures for adapter tests, live smoke behind flag |
| R5 | Agent cost runaway | Budget check in gateway, per-run token budget, alerts on spend rate |
| R6 | NOTIFY payload and connection limits | Notify IDs only; one LISTEN client per api instance; reconnect with backoff and catch-up by `Last-Event-ID` |
| R7 | pg-boss and app transaction atomicity | Use pg-boss `db` option with the same transaction; integration test asserts no orphan jobs on rollback |
| R8 | Ledger hot spot per workspace | Advisory lock per workspace keeps appends serial per chain; measure in T8.3; partition by workspace if needed |
| R9 | Scope creep from the prototype | Out-of-scope list in SPEC §11; new ideas go to a v1.1 backlog |
