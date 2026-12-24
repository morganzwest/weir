# Weir

**Run AI agents and workflows on your own server, with every action checked, approved and recorded.**

> **Early preview.** You can read the code and run it from source today. A one-command installer,
> ready-made images and upgrade support are still being built, so do not rely on it in production yet.

Agents and the systems around them trigger durable, auditable workflows through typed contracts.
Every event, from an API key, a signed webhook, an MCP client, a flow or an agent, goes through one
gateway with ordered checks (schema, permission, budget, rate limit, hop limit, idempotency).
Accepted events start versioned flows on a durable engine with approvals, waits and retries, and
every change is written to a hash-chained audit ledger. Agents act only through the contracts they
are granted, on any model provider.

## Licence in short

Weir is **source-available**, not open source. The full terms are in [LICENSE](LICENSE).

| You want to | Allowed? |
|---|---|
| Run it inside your own company, with every feature, for free | Yes |
| Change it for your own use | Yes |
| Charge a client to install, configure or support it on the client's own server | Yes |
| Host it for clients, or offer it as a service | Only with a commercial licence |
| Sell it, or remove or replace the Weir name and logo | No, unless we agree in writing |

The [TypeScript SDK](packages/sdk) and the [CLI](packages/cli) are under the MIT licence. See also
[TRADEMARK.md](TRADEMARK.md), [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Read more

- What the system does: [SPEC.md](SPEC.md) (requirement IDs FR-xx, NFR-xx, SEC-xx)
- Why it is built this way: [docs/adr](docs/adr)
- How code is written: [docs/CONVENTIONS.md](docs/CONVENTIONS.md); the build: [docs/BUILD_PLAN.md](docs/BUILD_PLAN.md)
- Operations: [docs/runbooks](docs/runbooks) (cut-over, observability, restore, secrets rotation,
  load test) and [infra/README.md](infra/README.md)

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

## Hosting

The whole stack runs on one Linux VM with Docker Compose and Caddy ([infra/compose](infra/compose)).
Under your domain, `app.` serves the console, `api.` the public API and live stream, `hooks.`
inbound webhooks and `mcp.` the MCP server. Until the installer is ready, setting up a server is a
manual job for someone who knows Docker and Linux: [infra/README.md](infra/README.md).

## Rules that keep the system safe

Every database access goes through `withTenant()`; every event through `gateway.publish()`; the
ledger is append-only; step handlers never write to the database; agents act only through granted
contracts; secrets are sealed with the vault and never logged; and no personal data goes into
logs, spans or ledger summaries. [CLAUDE.md](CLAUDE.md) lists them in full.
