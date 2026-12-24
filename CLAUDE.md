# CLAUDE.md

You are working on **Weir**: a multi-tenant platform where AI agents trigger durable, auditable workflows through typed contracts. Read this file fully at the start of every session.

## Source of truth
1. `SPEC.md`: what the system does (requirement IDs FR-xx, NFR-xx, SEC-xx).
2. `docs/adr`: architecture decisions. When SPEC.md is silent and the choice is hard to reverse or affects several packages, add an ADR (options with pros and cons, the decision, consequences) in the same PR as the code. Explain smaller choices in the PR description. Continue rather than stopping. Code comments cite `D-xx`: numbers from an internal decision log that is not published. Do not add new ones.
3. `docs/BUILD_PLAN.md`: phases and tasks. Work on exactly one task at a time.
4. `docs/CONVENTIONS.md`: how code is written, tested and styled.
5. The reference prototype (Weir artifact) for UX and copy.
If they conflict, SPEC.md wins, then the ADRs. Never silently invent behaviour: say in the ADR or the PR which choices SPEC.md does not make.

## Stack in one line
TypeScript everywhere · pnpm + Turborepo · Next.js App Router + shadcn/ui (`apps/console`) · Fastify (`apps/api`) · pg-boss engine (`apps/engine`) · isolated-vm sandbox (`apps/sandbox`) · Postgres 16 + pgvector via Drizzle · Better Auth · own LLM adapters · NOTIFY to SSE · OpenTelemetry · Docker Compose + Caddy on one Linux VM (any provider, ADR 0002; see "Hosting and deploys").

## Repo map
```
apps/console        console UI (server components, server actions, Better Auth routes)
apps/api        public API v1, webhooks, MCP, SSE, SCIM
apps/engine     pg-boss workers: routing, run advancement, agent turns, ingestion, retention
apps/sandbox    code step executor (no DB, no internet)
apps/website        marketing website and public docs (Next.js, static)
packages/db         Drizzle schema, migrations, withTenant, RLS helpers
packages/schemas    zod schemas shared by everything (events, flow definition, API)
packages/core       domain services (agents, contracts, flows, runs, approvals, policies, members)
packages/gateway    publish() and the ordered checks
packages/engine     advancer, step handlers, templates, next-node logic
packages/ledger     append, verify, redact, JCS hashing
packages/providers  model adapters (anthropic, openai, google, mistral, azure)
packages/knowledge  extract, chunk, embed, hybrid retrieval
packages/auth       Better Auth config and authorisation (roles, scopes)
packages/ui         shadcn primitives + Weir components and tokens
packages/telemetry  OTel setup, logger
packages/testing    factories, Testcontainers helpers, fake clock
infra/              docker compose, Caddyfile, Terraform, WAL-G config
```

## Commands
```
pnpm i                         install
pnpm dev                       docker compose (postgres, otel) + all apps in watch mode
pnpm db:generate               drizzle-kit generate (then review SQL)
pnpm db:migrate                apply migrations to local DB
pnpm db:seed                   seed the sample tenant (NQG demo data from the prototype)
pnpm lint | pnpm format        Biome
pnpm typecheck
pnpm test                      unit + integration (Testcontainers)
pnpm test:e2e                  Playwright against docker compose
pnpm check                     everything CI runs; must pass before you say a task is done
```

## Hosting
- The production stack is Docker Compose and Caddy on one Linux VM (`infra/compose/docker-compose.yml`, `infra/README.md`). Caddy serves `app.` console, `api.` API v1 and SSE, `hooks.` webhooks, `mcp.` MCP and the bare domain for the website, all under `WEIR_DOMAIN`.
- This repository never deploys to a server. CI checks every pull request and push to `main`; a version tag builds and publishes images.
- Configuration and secrets live on the host, never in the repository.
- People install Weir on their own 8 GB server with `infra/selfhost` (`install.sh`, `weirctl`, ADR 0005).
- A new service needs an image in the `ci.yml` matrix, a service in the production compose file that passes the `weir-deploy` policy and in `infra/selfhost/docker-compose.yml`, and (if public) a Caddy block.

## Golden rules (never break these)
1. **Tenancy**: every DB access goes through `withTenant()`. Never import a raw client outside `packages/db`. Every new tenant table gets RLS policies and an isolation test in the same PR.
2. **Gateway**: every event, from any source including flows and agents, goes through `gateway.publish()`. Never insert into `events` directly.
3. **Ledger**: append only via `ledger.append()`. Never UPDATE or DELETE ledger rows. Redaction only through `ledger_redact()`.
4. **Engine**: step handlers do not write to the DB (exception: channel adapters may write their own outbound message rows keyed by the side-effect idempotency key). Side effects use the `runId:nodeId:attempt` idempotency key. No `Date.now()` or `Math.random()` in engine code; use injected `clock` and `random`.
5. **Agents act only through granted contracts.** Never give an agent a tool that is not a contract.
6. **Secrets**: never log, return or store plaintext keys. Use `vault.encrypt/decrypt`.
7. **One task per PR.** Do not refactor unrelated code. Do not change SPEC.md or a merged migration without being asked.
8. **No PII** in logs, span attributes or error messages.

## How to do a task
1. Read the task in `docs/BUILD_PLAN.md` and every SPEC section it cites.
2. Restate the acceptance criteria as a checklist in your first message.
3. Write or update tests first for domain logic (red), implement (green), then refactor.
4. Keep the change inside the files the task lists; if you must touch others, say why.
5. Run `pnpm check`. Fix everything it reports.
6. For UI work, run the page in the browser, check light and dark, 360 px and 1440 px widths, keyboard only, and axe.
7. Write the PR description with the template (summary, task ID, FR IDs, tests, screenshots, migration and rollback notes).
8. Stop. Do not start the next task.

## Code style in brief (full rules in docs/CONVENTIONS.md)
- Strict TypeScript, no `any`, no `enum`, branded IDs from `newId()`.
- zod at every boundary; JSON Schema (Ajv) for contracts.
- Typed `WeirError` subclasses; API returns RFC 9457 problem details.
- Money in integer pence; times in UTC; IDs are TypeIDs (`run_…`).
- Biome formatting; kebab-case files; PascalCase components.
- Conventional Commits with requirement IDs: `feat(gateway): idempotency window check (FR-22)`.

## UI in brief
- shadcn/ui primitives only, extended via `cva` in `packages/ui`. Weir light and Weir dark tokens, Hanken Grotesk body, Bricolage Grotesque headings, Space Mono for IDs and code; radius 10 px controls, 14 px cards.
- Semantic tokens: `--agent` (blue) for anything an agent did; success, warning, danger, info for status, Ember `--approval` for approvals waiting. Status always has icon + word.
- Match the prototype's layout, copy and empty states. British English, sentence case, no em dashes in UI copy.
- Every destructive action has a confirmation that states the consequence; irreversible ones need typed confirmation.
- Live data via `useLiveTopic()`; new rows flash once; never reorder rows under the pointer.

## When you are unsure
Check SPEC.md, then `docs/adr`, then the prototype. If none of them settles it, choose the simplest option that keeps the golden rules (secure by default, auditable, no vendor lock-in, cheap to run), record it (ADR for a large choice, PR description for a small one) and continue. Stop and ask one specific question with options only when the choice is irreversible or would contradict SPEC.md.
