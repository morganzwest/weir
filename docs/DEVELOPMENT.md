# Development

How to run Weir from source, and where things live. The rules for writing code are in
[CONVENTIONS.md](CONVENTIONS.md), and [CLAUDE.md](../CLAUDE.md) has the short version for coding agents.

## Prerequisites

- Node.js 22 (`engines` allows newer, but production runs 22)
- pnpm (the version in `package.json` `packageManager`; `corepack enable` picks it up)
- Docker with Compose v2 (Postgres 16 with pgvector, Mailpit, the OpenTelemetry collector, Jaeger)
- OpenSSL, to create the local key-encryption key

## Run from source

```sh
cp .env.example .env
# The local key-encryption key that seals provider keys and secrets (never in the repository)
mkdir -p ~/.config/weir && openssl rand -out ~/.config/weir/kek 32
# then set WEIR_KEK_LOCAL_FILE in .env to that file's full path

pnpm i
pnpm infra:up         # Postgres, Mailpit, collector and Jaeger in Docker
pnpm db:migrate
pnpm db:seed          # the sample organisation (Northquay Group) and its workspaces
pnpm dev              # web on :3000, api on :3001, engine and sandbox, in watch mode
```

Open http://127.0.0.1:3000 and sign in as `morgan.west@nqg.example` with the password
`weir-demo-password`. Email (verification, invites, password resets) lands in Mailpit at
http://localhost:8025, and traces in Jaeger at http://localhost:16686.

No model provider keys? Set `WEIR_MODEL_PROVIDERS=fake` in `.env` before seeding and starting
the apps: agents then answer from deterministic fake adapters.

To run the four apps as production containers instead of `pnpm dev`, use `pnpm apps:up` (it
creates its own dev key in `infra/compose/secrets/`); `pnpm apps:down` stops them.

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` | Start the Docker services, then every app in watch mode |
| `pnpm infra:up`, `infra:down`, `infra:logs` | The local Docker services only |
| `pnpm apps:up`, `apps:down`, `apps:logs` | The apps as containers on top of the services |
| `pnpm db:generate` | Generate a migration from the Drizzle schema (review the SQL, add RLS) |
| `pnpm db:migrate` | Apply migrations to the local database |
| `pnpm db:seed` | Seed the sample organisation (idempotent) |
| `pnpm demo:traffic` | Send realistic traffic to the sample tenant |
| `pnpm lint`, `pnpm format` | Biome and the dependency rules; `format` fixes what it can |
| `pnpm typecheck` | TypeScript in every package |
| `pnpm test` | Unit and integration tests (Testcontainers, needs Docker) |
| `pnpm test:e2e` | Playwright against the console, in both themes, with axe |
| `pnpm test:gate` | The release gate journeys |
| `pnpm check` | Everything CI runs; must pass before a change is done |

## Repository map

```
apps/console        console: Next.js App Router, server components and actions, Better Auth routes
apps/api            public API v1, webhooks, MCP server, live updates (SSE), SCIM, OpenAPI
apps/engine         pg-boss workers: routing, run advancement, agent turns, ingestion, retention
apps/sandbox        code step executor (isolated-vm, no database, no internet)
apps/website        marketing website and public docs (Next.js, static pages)
packages/db         Drizzle schema, migrations, withTenant, row-level security helpers
packages/schemas    zod schemas shared by everything (events, flow definition, API, errors)
packages/core       domain services (agents, contracts, flows, runs, approvals, members, ...)
packages/gateway    publish() and the ordered checks
packages/engine     advancer, step handlers, templates, next-node logic
packages/ledger     append, verify, redact, JCS hashing
packages/providers  model adapters (Anthropic, OpenAI, Google, Mistral, Azure OpenAI)
packages/knowledge  extract, chunk, embed, hybrid retrieval
packages/auth       Better Auth configuration and authorisation (roles, scopes)
packages/vault      envelope encryption with per-organisation data keys and pluggable KEKs
packages/mcp-client outbound MCP client with its SSRF guard (connector contracts)
packages/sdk        @weirlabs/sdk: typed HTTP API client and flows in code
packages/ui         shadcn/ui primitives, Weir components and tokens
packages/telemetry  OpenTelemetry setup and the logger
packages/testing    factories, Testcontainers helpers, fake clock, fake providers
packages/config     shared TypeScript, Biome and Vitest configuration
infra/              Docker Compose, Caddy, Terraform, WAL-G, demo kits, load tests
docs/               spec companions, decisions, runbooks, prototype and its notes
```

The product console lives in `apps/console` (package `@weir/console`). `apps/website` is the marketing site and docs, served on the stack's own domain
.

## Rules that keep the system safe

Every database access goes through `withTenant()`; every event through `gateway.publish()`; the
ledger is append-only; step handlers never write to the database; agents act only through granted
contracts; secrets are sealed with the vault and never logged; and no personal data goes into
logs, spans or ledger summaries. [CLAUDE.md](../CLAUDE.md) lists them in full.

## About the references in the code

- `FR-xx`, `NFR-xx` and `SEC-xx` are requirements in [SPEC.md](../SPEC.md).
- `T1.2` is a task in [BUILD_PLAN.md](BUILD_PLAN.md).
- `D-xx` is an entry in an internal decision log that is not published. The comment beside it says
  what matters. Larger decisions are in [adr](adr).
