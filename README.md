<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/website/public/brand/weir-logo-on-dark.svg">
  <img src="apps/website/public/brand/weir-logo-on-light.svg" alt="Weir" height="64">
</picture>

### The control layer for AI agents

Run AI agents and workflows on your own server, with every action checked, approved and recorded.

[Get started](#get-started) · [How it works](#how-it-works) · [Documentation](#documentation) · [Licence](#licence)

![Status: early preview](https://img.shields.io/badge/status-early_preview-C6F432?style=flat-square&labelColor=16181D)
![Licence: source-available](https://img.shields.io/badge/licence-source--available-C6F432?style=flat-square&labelColor=16181D)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-C6F432?style=flat-square&labelColor=16181D)
![Postgres 16](https://img.shields.io/badge/Postgres-16-C6F432?style=flat-square&labelColor=16181D)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/flow-dark.png">
  <img src="docs/images/flow-light.png" alt="A flow open in the Weir console">
</picture>

> [!NOTE]
> **Early preview.** Weir installs with one command, from ready-made images, and updates itself with a
> backup first. It is still new: keep your own backups, and try it before you depend on it.

## Why Weir

AI agents are useful when they can act, and risky for the same reason. Weir sits between your agents
and your systems. An agent can only do what a **contract** allows, a person signs off what matters,
and every step is written down.

- **Contracts, not free rein.** Each action is a typed contract with a risk level. An agent gets only
  the ones you grant, within a daily budget.
- **People stay in charge.** Risky actions wait for approval. The approver sees the facts and can
  edit the reply or the amount first.
- **Flows that finish.** Versioned workflows with waits, retries and approvals carry on after a restart.
- **A record you can check.** Every change goes into a hash-chained audit ledger, so tampering shows.
- **Any model.** Anthropic, OpenAI, Google, Mistral and Azure OpenAI, with your own keys.
- **Your server, your data.** Everything runs on one Linux machine with Docker. Every feature is included.

## What it looks like

| Approvals | Audit ledger |
|---|---|
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/approvals-dark.png"><img src="docs/images/approvals-light.png" alt="An approval waiting for a decision"></picture> | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/ledger-dark.png"><img src="docs/images/ledger-light.png" alt="The audit ledger"></picture> |

## How it works

```mermaid
flowchart LR
  A["Agents, apps, webhooks,<br>MCP clients"] --> G{{"Gateway<br>schema · permission · budget<br>rate · hop limit · duplicates"}}
  G -- accepted --> E["Flow engine<br>steps · waits · retries"]
  G -- refused --> L[("Audit ledger")]
  E --> P["A person approves"]
  P --> E
  E --> S["Your systems"]
  E --> L
```

Everything, including what agents and flows do themselves, goes through the same gateway. There is no
side door.

**Works with** HubSpot, Stripe, Aircall, Microsoft Teams, SharePoint, any MCP server, signed webhooks
and a public API. **Sign-in** covers passwords, passkeys, two-factor, SAML single sign-on and SCIM.

## Get started

On a fresh Ubuntu or Debian server with 8 GB of memory:

```sh
curl -fsSL https://weir.morganwest.me/install.sh | sudo sh
```

It checks the server, asks for your domain, creates every password and prints a link to create the
first account. Add `-s -- --local` after `sudo sh` to try it without a domain, and run
`sudo weirctl update` to move to a new version. Requirements, backups and every option are in the
[self-hosting guide](infra/selfhost/README.md).

### Run it from source

You need Node.js 22, pnpm, OpenSSL and Docker with Compose v2.

```sh
git clone https://github.com/morganzwest/weir.git && cd weir
cp .env.example .env

# The key that seals secrets. Keep it out of the repository.
mkdir -p ~/.config/weir && openssl rand -out ~/.config/weir/kek 32
# Then, in .env, set WEIR_KEK_LOCAL_FILE to that file's full path,
# and WEIR_MODEL_PROVIDERS=fake to try it without any model keys.

pnpm i
pnpm infra:up      # Postgres, a test mailbox and tracing, in Docker
pnpm db:migrate
pnpm db:seed       # a sample company to explore
pnpm dev
```

Open http://127.0.0.1:3000 and sign in as `morgan.west@nqg.example` with the password
`weir-demo-password`. More detail is in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Documentation

| Guide | What is inside |
|---|---|
| [Self-hosting](infra/selfhost/README.md) | Install, update, back up and restore on your own server |
| [Development](docs/DEVELOPMENT.md) | Commands, repository map and how the pieces fit |
| [Specification](SPEC.md) | What the system does, requirement by requirement |
| [Architecture decisions](docs/adr) | The big choices and why |
| [Hosting](infra/README.md) and [runbooks](docs/runbooks) | Servers, monitoring, restores and key rotation |
| [Threat model](docs/security/threat-model.md) | What we defend against and the accepted risks |
| [TypeScript SDK](packages/sdk) and [CLI](packages/cli) | Write flows in code and publish from CI |

## Licence

Weir is **source-available**, not open source. The full terms are in [LICENSE](LICENSE).

| You want to | Allowed? |
|---|---|
| Run it inside your own company, with every feature, for free | ✅ Yes |
| Change it for your own use | ✅ Yes |
| Charge a client to install, configure or support it on the client's own server | ✅ Yes |
| Host it for clients, or offer it as a service | 💬 With a commercial licence |
| Sell it, or remove or replace the Weir name and logo | ❌ Not without written agreement |

The SDK and the CLI are under the MIT licence. See also [the name and logo](TRADEMARK.md),
[contributing](CONTRIBUTING.md) and [reporting a security problem](SECURITY.md).

Copyright © 2026 Morgan West.
