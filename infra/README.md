# Weir infrastructure

Everything needed to run Weir outside a developer laptop. Provider neutral by design
(`docs/adr/0002-vendor-agnostic-infrastructure.md`): the reference deployment is one AWS EC2 host,
and the same files run on any Linux VM with Docker (Hetzner, DigitalOcean, OVHcloud, Azure, GCP,
on-premises).

| Path | What it is |
|---|---|
| `compose/docker-compose.dev.yml`, `compose/docker-compose.apps.yml` | Local development (`pnpm infra:up`, `pnpm apps:up`) |
| `compose/docker-compose.yml` | Production stack: Caddy, website, web, api, engine, embeddings, sandbox, Postgres, WAL-G, OTel collector |
| `compose/production.env.example` | Template for the host's `/opt/weir/.env`: registry, domain, passwords, backup storage, telemetry |
| `compose/Caddyfile` | TLS (Let's Encrypt, any DNS) and routing for the domain itself (website) and `app.`, `api.`, `hooks.`, `mcp.` |
| `compose/otel-collector.yaml`, `compose/otel-collector.otlp.yaml` | Collector: local only (default) or export to any OTLP/HTTP backend |
| `compose/walg/backup.sh`, `systemd/` | Nightly WAL-G base backup and 35-day retention (NFR-05); the units are installed by host-bootstrap |
| `selfhost/` | One-command install for one 8 GB server (ADR 0005): `install.sh`, `weirctl`, its own compose file and Caddyfiles. Guide: `selfhost/README.md` |
| `scripts/deploy.sh` | `weir-deploy` on the host (installed root-owned by host-bootstrap, never from a release): env files, compose policy, config, registry login, migrations, `up -d --wait`, rollback |
| `scripts/tests/deploy-test.sh` | Tests for `weir-deploy`, `weir-deploy-bundle` and `weir-metadata-guard` (stub Docker; see its header) |
| `scripts/tests/selfhost-test.sh`, `scripts/tests/selfhost-install-test.sh` | Tests for `selfhost/`: quick with a stub Docker, and a real install on a throwaway server |
| `terraform/modules/host-bootstrap` | cloud-init for any VM: Docker, data volume, deploy entry point, SSH hardening |
| `terraform/providers/aws` | Reference cloud stack (EC2, EBS, S3, KMS, SSM, Route 53, GitHub OIDC) |
| `terraform/providers/hetzner` | Stub and resource mapping for the low-cost alternative |
| `postgres/`, `migrate/` | `weir-postgres` (Postgres 16, pgvector, WAL-G) and `weir-migrate` images |

## How a release reaches a host

1. A version tag runs `.github/workflows/release.yml`, which publishes scanned images to the registry
   (GHCR by default). This repository never deploys to a server.
2. Your own private pipeline, or you by hand, builds a release bundle (compose file, Caddyfile, collector configs, WAL-G script)
   and hands it to the host as data; nothing in it is executed on the host:
   - `DEPLOY_MODE=ssh` (default, any provider): streamed over SSH to the `weir-deploy` user, whose
     key can only run `deploy <tag>` (forced command, then one sudo rule for
     `/usr/local/sbin/weir-deploy-bundle`).
   - `DEPLOY_MODE=ssm` (AWS): uploaded to S3; the Terraform-managed SSM document fetches it and
     hands it to the same `weir-deploy-bundle`.
   `weir-deploy-bundle` accepts only directories and regular files and runs the host's own
   `/usr/local/sbin/weir-deploy` on them. That checks the compose file against a host policy
   (no privileged containers, host namespaces, devices, added capabilities or bind mounts outside
   `/opt/weir/{caddy,otel,walg}` and the Postgres data path), so the deploy identity can choose a
   release but cannot become root (ADR 0002 section 6).
3. `weir-deploy` reads the host's env files from its config source (`/etc/weir/deploy.env`):
   `file` = `/opt/weir/config/{compose-env,app-env,registry-pull}` (any provider), `ssm` = AWS
   SSM Parameter Store `/weir/<env>/...`. It then pulls, migrates, starts and health-checks the
   release. If any step fails it restores every file it installed (env files, compose file,
   Caddyfile, collector configs) and, if containers were touched, starts the last healthy release
   (`/opt/weir/RELEASE`) again. It keeps the images of the current and the previous release.

## New host on any provider (no Terraform)

1. Create an Ubuntu 24.04 VM (4 vCPU / 16 GB for the reference load) with a separate data volume
   (200 GB). Firewall: 80/tcp, 443/tcp, 443/udp in; 22/tcp from your admin and CI addresses.
2. Run `terraform/modules/host-bootstrap/files/bootstrap.sh` as root (see that module's README), with
   the CI deploy public key in `/etc/weir/deploy_authorized_key`.
3. Write `/opt/weir/config/compose-env` (mode 0600) from `compose/production.env.example`, with
   a bucket on any S3-compatible store for WAL-G, and `registry-pull` if the images are private.
4. Point your domain itself (the website) and `app.`, `api.`, `hooks.`, `mcp.` under it at
   the VM (any DNS provider).
5. Send the host a release bundle as described above, from your own private pipeline or by hand.
   Build the website image with your console's address (`NEXT_PUBLIC_APP_URL`).

On AWS, use `terraform/providers/aws` instead; its README has the full procedure.

## Validation

`docker compose -f compose/docker-compose.yml config` (with a filled-in `.env`), `shellcheck` on
the shell scripts, `scripts/tests/deploy-test.sh` (in a container, see its header), `terraform fmt -check -recursive terraform` and `terraform validate` in each
provider directory (or the `tofu` equivalents). Nothing in this directory is applied by CI.
