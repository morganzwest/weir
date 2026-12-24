# ADR 0002: Vendor-agnostic infrastructure with low-cost defaults

- **Status:** Accepted (T0.6 follow-up). Decided by the Head of Technology under the owner's standing
  instruction: "vendor agnostic but also with cheap options (EC2 > RDS for example)", enterprise
  grade, ready to commercialise.
- **Date:** 2026-12-05
- **Requirements:** SPEC §7.1 (runtime containers), SEC-03 (secrets at rest), SEC-05 (sandbox),
  NFR-05 (backups), NFR-06 (availability), NFR-10 (observability); BUILD_PLAN §3.6, §3.7, T0.6, T3.3
- **Amends:** ADR 0001 rule 4 (the OTel collector now always joins `egress`, see §9)
- **Implemented in:** `infra/` (compose, scripts, terraform), `.github/workflows/`, `.env.example`

## Context

T0.6 built a sound single-host stack, but every edge of it was AWS-shaped: WAL-G hard-wired to
`aws:kms` server-side encryption, `deploy.sh` reading only SSM Parameter Store and logging in only
to GHCR, deploys only through SSM Run Command, a bootstrap script that found its data disk by EBS
volume ID, and one flat Terraform root that mixed host bootstrap with AWS resources.

Weir is a product we intend to sell. That changes the infrastructure brief in three ways:

1. **Customers choose the cloud.** Enterprise buyers increasingly ask for EU-sovereign hosting
   (Hetzner, OVHcloud, Scaleway), their own Azure or GCP tenancy, or a self-hosted install. A stack
   that only runs on AWS loses those deals or forces a rewrite under deadline.
2. **Unit cost matters before scale.** A single-tenant or staging host on AWS costs four to five
   times the same machine on Hetzner (§11). Margin on small customers depends on being able to run
   the cheaper option without forking the code.
3. **Auditability.** Security reviews ask the same questions on every cloud: where are backups,
   who holds the keys, how do deploys reach production, what is the blast radius of a CI key. The
   answers should be one design with provider adapters, not one design per provider.

The guiding rule: **the host and everything on it are provider neutral; a provider stack only
supplies a VM, a disk, a bucket, a firewall, DNS and (where available) a KMS key and a host
identity.** AWS stays the reference implementation, because it is what T0.6 built and what most
enterprise procurement teams already approve.

## Decision summary

| # | Concern | Decision (default) | Adapters / alternatives supported |
|---|---|---|---|
| 1 | Compute | One Linux VM (Ubuntu 24.04) running Docker Compose; AWS EC2 `m7i.xlarge` is the reference host | Hetzner CCX, DigitalOcean, OVHcloud, Azure, GCP, Scaleway, on-premises: any VM with cloud-init and Docker |
| 2 | Database | Self-hosted Postgres 16 in the compose stack on the VM's data disk | Documented upgrade path: dedicated DB VM with streaming replica, then managed (RDS / Cloud SQL / Azure Flexible Server) |
| 3 | Backups | WAL-G to any S3-compatible object store, configured by env | AWS S3 (reference, SSE-KMS), Cloudflare R2, Backblaze B2, Wasabi, Hetzner Object Storage, MinIO; client-side libsodium encryption off AWS |
| 4 | Secrets KEK (SEC-03) | Pluggable `KekProvider` interface (implemented in T3.3) | `local-file` (dev, self-host), `aws-kms` (reference), `gcp-kms`, `azure-keyvault`, `vault-transit` (OpenBao / HashiCorp Vault) |
| 5 | Container registry | Any OCI registry; GHCR default | ECR (instance-role login), GitLab, ACR, Artifact Registry, Harbor, Zot, Docker Hub |
| 6 | Deploys | Plain SSH + `docker compose`, with a forced-command deploy key (`DEPLOY_MODE=ssh`) | AWS SSM Run Command (`DEPLOY_MODE=ssm`), the AWS reference default |
| 7 | Host config and secrets | Files in `/opt/weir/config` (`WEIR_CONFIG_SOURCE=file`) | AWS SSM Parameter Store (`ssm`) |
| 8 | IaC | Terraform or OpenTofu: `modules/host-bootstrap` (cloud-init, shared) + `providers/<cloud>` stacks | `providers/aws` (reference, complete), `providers/hetzner` (stub) |
| 9 | DNS and TLS | Caddy with Let's Encrypt (HTTP-01 / TLS-ALPN-01); any DNS provider holds four A records and a CAA record | Route 53 in the AWS stack; Cloudflare, Hetzner DNS, Azure DNS, Cloud DNS elsewhere |
| 10 | Observability | OTel collector on the host exporting OTLP/HTTP to any backend; Grafana Cloud free tier for staging and early customers | Self-hosted Grafana LGTM (Loki, Grafana, Tempo, Mimir) on a separate small VM; Honeycomb, Datadog, New Relic, Elastic |

Each decision is argued below with the options compared.

## 1. Compute

| Option | Pros | Cons |
|---|---|---|
| **A. One Linux VM + Docker Compose (chosen)** | Same artefact on every cloud and on-premises; cheapest possible footprint; one place to debug; T0.6 already built it; meets NFR-06 99.5% (single instance) | Single point of failure (accepted for v1 by NFR-06); vertical scaling only; OS patching is ours |
| B. Kubernetes (EKS / GKE / AKS / k3s) | Portable API, rolling deploys, horizontal scaling | Control plane fees (EKS ~$73/month) and node overhead; large operational surface for a 2-3 person team; nothing in v1 needs it |
| C. Cloud PaaS (ECS Fargate, Cloud Run, Azure Container Apps) | No host patching; per-request scaling | Each is proprietary, so portability is lost; long-running engine workers and the isolated sandbox network do not map cleanly; 2-3x VM cost for steady load |
| D. Nomad / Docker Swarm | Lighter than Kubernetes, multi-host | Niche skills; still needs the single-host problems solved first |

**Decision: A.** Requirements for a host: x86-64 or arm64, Ubuntu 24.04 or Debian 12, cloud-init
(or a person running `bootstrap.sh`), a second block device for Postgres, inbound 80/443 (plus 22 for
SSH deploys), unrestricted outbound. AWS `m7i.xlarge` stays the reference (BUILD_PLAN §3.7);
equivalents with 4 vCPU and 16 GB: Hetzner CCX23, DigitalOcean General Purpose 4/16, OVHcloud
B3-16, Azure D4as v5, GCP e2-standard-4 / n2-standard-4. Kubernetes is revisited when NFR-06 moves
to 99.9% with more than two app hosts, not before.

## 2. Database

| Option | Pros | Cons |
|---|---|---|
| **A. Self-hosted Postgres in the compose stack on the VM (chosen)** | Cheapest (no separate instance); identical on every provider; we control extensions (pgvector, pgcrypto) and versions; pg-boss and NOTIFY latency is local; WAL-G gives RPO 60 s | We own backups, restores, upgrades and tuning; shares CPU and RAM with the apps; no automatic failover |
| B. Managed (RDS, Cloud SQL, Azure Flexible Server) | Automated backups, minor upgrades, Multi-AZ failover; good for audits | +$150 to $360 a month at our size (§11); each provider differs (extensions, parameters, IAM auth); ties the product to one cloud's database; LISTEN/NOTIFY works but connection limits and proxies need care |
| C. Dedicated Postgres VM (self-hosted, separate host) | Isolates DB from app load; still portable and cheap | A second host to patch; network hop; not needed at v1 load |

**Decision: A** for v1, with an explicit upgrade path that keeps every step portable:

1. **Today (99.5%)**: Postgres container on the VM; data on a separate volume; WAL archived within
   60 s; nightly base backups; monthly restore drill (NFR-05).
2. **First customer with an uptime SLA above 99.5%, or the DB is the bottleneck**: move Postgres to a
   dedicated VM (same `weir-postgres` image, same WAL-G config) with a streaming hot standby on a
   second VM; failover by Patroni or by a documented manual promote. Apps change only
   `DATABASE_URL`.
3. **Customer or auditor requires managed DB**: RDS / Cloud SQL / Azure Flexible Server. Preconditions
   already kept: Postgres 16, only extensions that all three offer (pgvector, pgcrypto), no
   superuser at runtime (SEC-01 roles), migrations as `weir_owner`. Migration by logical
   replication or `pg_dump`/restore inside a maintenance window. This is the NFR-06 99.9% path
   (with a second app host).

## 3. Backups (NFR-05)

| Option | Pros | Cons |
|---|---|---|
| **A. WAL-G to any S3-compatible store, configured by env (chosen)** | One tool everywhere; PITR with RPO ≤ 60 s; every serious provider speaks S3; can back up to a different provider than the host (off-site by design) | S3 compatibility varies at the edges (SSE, path style); credentials off AWS are static keys |
| B. Provider snapshots only (EBS DLM, Hetzner backups) | Zero setup | Crash-consistent only, no PITR, same provider as the host, Hetzner server backups skip volumes; fails NFR-05 |
| C. pgBackRest | Excellent, also S3-compatible | Second tool to learn; WAL-G is already in the image and working |
| D. Managed DB backups | Built in | Only with option 2B |

**Decision: A.** Configuration is plain environment in `/opt/weir/.env`:
`WALG_S3_PREFIX` (required), `AWS_REGION`, and optionally `AWS_ENDPOINT`, `AWS_S3_FORCE_PATH_STYLE`,
`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, `WALG_S3_SSE` / `WALG_S3_SSE_KMS_ID`,
`WALG_S3_STORAGE_CLASS`, `WALG_LIBSODIUM_KEY` / `WALG_LIBSODIUM_KEY_TRANSFORM`. Optional keys are
passed into the `postgres` and `walg` containers only when set (compose keys without a value).

Rules:

- **On AWS (reference)**: instance role credentials through IMDSv2, `WALG_S3_SSE=aws:kms` with the
  storage key; bucket versioned, TLS-only, public access blocked (Terraform).
- **Everywhere else**: a bucket-scoped access key, and **client-side encryption with
  `WALG_LIBSODIUM_KEY`** so the store never holds plaintext. The libsodium key is kept in the
  company password manager as well as on the host; without it backups cannot be restored, so the
  restore drill must use the off-host copy.
- **Store choice off AWS**: Cloudflare R2 (no egress fees, so restore drills are free) or Backblaze
  B2 (cheapest storage); Hetzner Object Storage when everything should stay with one EU provider;
  MinIO for air-gapped self-host. Prefer a different provider or region from the host, so a provider
  incident cannot take both.
- Object lock / immutability (ransomware protection) is available on S3, B2 and Wasabi and is
  recommended for production buckets; it is a bucket setting, not a code change.

## 4. Secrets key-encryption key (SEC-03)

SEC-03 requires AES-256-GCM per-organisation data keys (DEKs) wrapped by a key-encryption key (KEK).
SPEC names AWS KMS. A self-hosted or non-AWS customer needs another KEK holder.

| Option | Pros | Cons |
|---|---|---|
| **A. Pluggable `KekProvider` with several adapters (chosen)** | Runs anywhere; customers can bring their own KMS (a common enterprise ask); one envelope format | Several adapters to test (fixtures plus one live smoke test each, as for model providers) |
| B. AWS KMS only (SPEC today) | Simplest; $1 a month a key; audited (CloudTrail) | Non-AWS hosts need long-lived IAM user keys; blocks self-host and sovereign deals |
| C. Local KEK file only | Free; no network dependency | KEK sits on the same host as the ciphertext and in its disk snapshots; weak story in a security review; no audit log, no HSM |
| D. OpenBao / Vault transit only | Open source, portable, audit log | Another stateful service to run, unseal and back up; overkill for the AWS reference |

**Decision: A.** Interface (to live in the vault package, implemented in T3.3; names may be refined
there, the contract may not):

```ts
/** Wraps and unwraps per-organisation data keys. Never sees or returns tenant data. */
export interface KekProvider {
  /** Stable adapter id stored with every wrapped key: "local-file" | "aws-kms" | "gcp-kms" | "azure-keyvault" | "vault-transit". */
  readonly id: KekProviderId;
  /** Provider-specific reference of the current KEK (key ARN, key resource name, key URL, transit key name, file fingerprint). */
  readonly keyRef: string;
  /** Wraps a 32-byte DEK. `context` is bound as additional authenticated data / encryption context. */
  wrap(dek: Uint8Array, context: KekContext): Promise<WrappedDek>;
  /** Unwraps with the key and version recorded in `wrapped`, not necessarily the current one. */
  unwrap(wrapped: WrappedDek, context: KekContext): Promise<Uint8Array>;
  /** Cheap round trip used by /health (readiness) and at startup; must not log key material. */
  check(): Promise<void>;
}

export interface KekContext {
  orgId: string;          // binds the wrapped DEK to its organisation (copy-paste between orgs fails)
  purpose: 'org-dek';     // room for future key types
}

export interface WrappedDek {
  provider: KekProviderId;
  keyRef: string;
  keyVersion?: string;    // when the provider exposes versions (GCP, Azure, Vault)
  ciphertext: Uint8Array;
}
```

- Selected by `WEIR_KEK_PROVIDER` with adapter settings `WEIR_KEK_LOCAL_FILE`,
  `WEIR_KEK_AWS_KEY_ID`, `WEIR_KEK_GCP_KEY_NAME`, `WEIR_KEK_AZURE_KEY_ID`,
  `WEIR_KEK_VAULT_ADDR` / `_MOUNT` / `_KEY` (documented in `.env.example`). Credentials come from
  the platform identity where one exists (EC2 instance role, GCP service account, Azure managed
  identity) or the adapter's standard variables.
- `local-file`: AES-256-GCM with a 32-byte key file (mode 0400, outside the repo and outside the
  data volume), 12-byte random nonce, `orgId` as AAD. Allowed in `NODE_ENV=production` only with
  `WEIR_KEK_ALLOW_LOCAL_FILE=true`, for single-tenant self-hosting; multi-tenant SaaS production
  must use a remote KMS.
- **Rotation**: KMS-side rotation (yearly, already on for the AWS key) needs no re-wrap. Changing
  provider or key is a background job that unwraps with the old provider and re-wraps with the new
  one, organisation by organisation; both providers are configured during the move.
- **Crypto-shredding**: deleting an organisation deletes its wrapped DEK, which makes every secret
  of that organisation unreadable, backups included.
- **Default per environment**: AWS reference uses `aws-kms` through the instance role (Terraform
  output `kek_settings`). A non-AWS SaaS host uses a remote KMS of any cloud (an AWS KMS key with a
  scoped IAM user costs about $1 a month) or OpenBao transit on a separate VM; `local-file` is for
  development and single-tenant self-host only.

## 5. Container registry

| Option | Pros | Cons |
|---|---|---|
| **A. Any OCI registry, GHCR default (chosen)** | GHCR is free for this use, sits next to the code, uses the workflow token (no stored secret); images are standard OCI, so any registry works | Pull from a non-AWS host needs a token for private packages |
| B. ECR only | Instance-role pulls; in-region | AWS-only; cross-cloud pulls need credentials anyway |
| C. Self-hosted Harbor / Zot | Full control, air-gap | Another service to run and back up |

**Decision: A.** CI pushes to `IMAGE_REGISTRY` / `IMAGE_NAMESPACE` (repository variables; default
`ghcr.io/<owner>`; non-GHCR registries use `REGISTRY_USERNAME` / `REGISTRY_PASSWORD` secrets). The
host pulls `IMAGE_PREFIX` and logs in with the `registry-pull` entry (`<user>:<token>`), or with the
instance role when the registry is ECR. Images are scanned in CI (Trivy) whatever the registry;
cosign signing and verification on pull is a later hardening item.

## 6. Deploys

| Option | Pros | Cons |
|---|---|---|
| **A. SSH + `docker compose`, forced-command deploy key (chosen default)** | Works on every provider and on-premises; no agent; easy to reason about; the key can only run `deploy <tag>` | Port 22 open to the CI runners (GitHub-hosted runners have no fixed IPs); key management is ours |
| B. AWS SSM Run Command | No inbound port; IAM-scoped, CloudTrail-audited, OIDC from GitHub (no stored key) | AWS-only |
| C. Pull-based agent on the host (Watchtower, a small poller) | No inbound access at all | Host needs registry and repo credentials; weaker change control; harder to see failures in CI |
| D. Self-hosted runner or WireGuard/Tailscale to the host | Port 22 can stay closed to the internet | Another component to run and secure |

**Decision: A as the portable default, B as the AWS adapter and the AWS reference's default.**
`release.yml` reads `DEPLOY_MODE` (`ssh` | `ssm`, default `ssh`). Both transports deliver the same
release bundle to the same host entry point, `/usr/local/sbin/weir-deploy-bundle`, which runs the
host's own `weir-deploy` (`infra/scripts/deploy.sh`), so behaviour (compose policy, migrations,
health wait, automatic rollback) is identical.

**The bundle is data, not code.** `weir-deploy`, the bundle entry point, the metadata guard
and the WAL-G backup units are installed root-owned by `modules/host-bootstrap` and change only when
an operator re-runs `bootstrap.sh`; nothing from a release is executed on the host. The bundle may
hold only directories and regular files, `weir-deploy` reads a fixed list of them, and the compose
file must pass a host policy before Docker sees it: no privileged mode, host namespaces, devices,
capabilities beyond `NET_BIND_SERVICE`, weakened security options, builds, other runtimes, external
or non-bridge networks, volume driver options, file-backed secrets or configs, env files other than
`app.env`, or bind mounts other than `/opt/weir/{caddy,otel,walg}` and the Postgres data path.
So the deploy key or role chooses a release; it cannot run commands as root. It does still choose
the application images and so the code that receives the application's secrets, as CI always has;
signed images (cosign, §5) are the control for that.

SSH hardening (built into `modules/host-bootstrap`):

- Dedicated user `weir-deploy`: no password, not in the `docker` group (which would be root).
- `authorized_keys`: `restrict,command="/usr/local/bin/weir-deploy-ssh"`: no PTY, no forwarding;
  the forced command accepts only `deploy <tag>` with the tag pattern `weir-deploy` also enforces.
- One sudo rule: `/usr/local/sbin/weir-deploy-bundle`, which reads the bundle from stdin
  (size-capped, regular files only), extracts it and runs the host's `weir-deploy` on it. Before
  that change it ran the bundle's own `deploy.sh`, which made the deploy key root in practice.
- Host key pinned in GitHub (`DEPLOY_SSH_KNOWN_HOSTS`, `StrictHostKeyChecking=yes`), never trust on
  first use. Password and keyboard-interactive login disabled host-wide.
- The deploy key lives only in the GitHub environment `staging` (restricted to `main`), so only a
  merged commit can deploy. Port 22 can be narrowed to an admin VPN or a self-hosted runner later
  (option D) without code changes.

On AWS the reference keeps SSM (no inbound port, OIDC, CloudTrail); SSH can be enabled there with
`deploy_ssh_public_key` and `ssh_ingress_cidrs`.

## 7. Host config and secrets

| Option | Pros | Cons |
|---|---|---|
| **A. Root-owned files in `/opt/weir/config` (chosen default)** | Works everywhere; any secret manager can write them (sops, OpenBao agent, 1Password CLI, cloud secret managers); simple to audit (`ls -l`) | Rotation is a manual or tooling step; files are on the host disk |
| B. AWS SSM Parameter Store | KMS-encrypted, IAM-scoped, versioned, free tier | AWS-only |
| C. Vault / OpenBao agent templating | Dynamic secrets, leases | Another service; overkill for v1 |

**Decision: A, with B as the AWS adapter** (`WEIR_CONFIG_SOURCE`, set per host in
`/etc/weir/deploy.env` by bootstrap). The same three entries in both: `compose-env`, `app-env`,
`registry-pull`. `deploy.sh` regenerates `/opt/weir/.env` (0600) from the source on every deploy,
so the source stays the single truth.

## 8. Infrastructure as code

| Option | Pros | Cons |
|---|---|---|
| **A. Terraform/OpenTofu, provider-neutral module + per-provider stacks (chosen)** | Shared host bootstrap, thin provider stacks; works with either binary (OpenTofu is MPL-licensed, Terraform BSL); no state migration for the existing AWS stack | One stack per provider to maintain |
| B. One multi-cloud abstraction module (`var.provider`) | Single entry point | Lowest-common-denominator resources, conditional sprawl, hard to review |
| C. Pulumi / Crossplane | Real languages / Kubernetes-native | New skills; Crossplane needs Kubernetes |
| D. Ansible only | Good at host config | Weak at cloud resources and state |

**Decision: A.**

```
infra/terraform/
  modules/host-bootstrap/   cloud-init (#cloud-config) for any VM; scripts also run by hand
  providers/aws/            reference stack (moved from infra/terraform/, resource addresses unchanged)
  providers/hetzner/        stub: resource mapping and sketch
```

Required versions: Terraform >= 1.10 or OpenTofu >= 1.10 (S3 backend `use_lockfile`). Each provider
directory has its own state. The bootstrap is cloud-init, not provider user-data scripts, so the same
document works on every cloud with cloud-init; payloads are gzip+base64 to stay well inside the
16 KB EC2 user-data limit.

## 9. DNS and TLS

| Option | Pros | Cons |
|---|---|---|
| **A. Caddy with Let's Encrypt HTTP-01 / TLS-ALPN-01, any DNS (chosen)** | No DNS API credentials on the host; works with every DNS provider; automatic renewal; OCSP stapling | Needs ports 80/443 reachable; no wildcard certificates (four names are fine) |
| B. Caddy with DNS-01 (provider plugin) | Wildcards; works behind private ingress | DNS API token on the host; custom Caddy build per DNS provider |
| C. Cloud load balancer certificates (ACM, etc.) | Managed | Adds a load balancer ($18+/month on AWS) and provider lock-in |

**Decision: A.** DNS needs four A records (`app.`, `api.`, `hooks.`, `mcp.`) and a CAA record
limiting issuance to Let's Encrypt; Route 53 in the AWS stack, any provider elsewhere. Putting
Cloudflare's proxy in front is allowed (set its SSL mode to Full (strict)) but not assumed.

## 10. Observability (NFR-10)

| Option | Pros | Cons |
|---|---|---|
| **A. OTel collector on the host, OTLP/HTTP to a configurable backend; Grafana Cloud free tier first (chosen)** | Apps only ever speak OTLP to the local collector, so the backend is a config change; Grafana Cloud free tier (about 50 GB logs, 50 GB traces, 10k metric series, 14-day retention) costs nothing at staging scale; same stack can be self-hosted | Free tier limits; data leaves the host (no PII by rule 8) |
| B. Self-hosted Grafana LGTM on a separate small VM | Full data control, fits sovereign customers, about EUR 5-10 a month on Hetzner | Another host to run, back up and secure |
| C. Datadog / New Relic / Honeycomb | Best UX, alerting built in | Cost grows quickly with hosts and spans; vendor agents (avoided by using OTLP) |
| D. Cloud-native (CloudWatch, Cloud Logging, Azure Monitor) | Integrated | Different on each cloud |

**Decision: A, with B as the documented self-hosted target.** The collector loads
`otel-collector.yaml` (local counting only, default) or `otel-collector.otlp.yaml` (export) via
`OTEL_COLLECTOR_CONFIG`; the backend is `OTEL_BACKEND_ENDPOINT` plus an optional
`OTEL_BACKEND_AUTHORIZATION` header. Because the backend is now a runtime setting, the collector is
always on the `egress` network. **This amends ADR 0001 rule 4** ("internal-only until a backend is
chosen"): the collector holds no credentials except the backend token, and still cannot reach the
sandbox network.

## 11. Rough monthly cost of the reference setup

On-demand list prices, approximate, excluding VAT, support plans and unusual egress; checked against
public price pages in late 2026 and to be confirmed with each provider's calculator before
committing. Workload: one 4 vCPU / 16 GB host, 40 GB root + 200 GB data disk, about 150 GB of
backups, under 100 GB egress.

| Item | AWS eu-west-2 (reference) | Hetzner (DE/FI) | DigitalOcean (LON1) | GCP europe-west2 | Azure UK South |
|---|---|---|---|---|---|
| VM 4 vCPU / 16 GB | m7i.xlarge ~$175 | CCX23 (dedicated) ~$32 | GP 4/16 ~$126 | e2-standard-4 ~$130 | D4as v5 ~$165 |
| Disks (root + 200 GB data) | gp3 ~$22 | volume ~$10 | volume ~$20 | pd-balanced ~$28 | Premium SSD v2 / P15 ~$35 |
| Disk snapshots | DLM, 7 daily ~$8 | n/a (WAL-G) | ~$5 | ~$6 | ~$8 |
| Backup storage (WAL-G) | S3 ~$6 | Object Storage ~$6 (1 TB incl.) | Spaces ~$5 | GCS ~$5 | Blob ~$5 |
| KMS (KEK + storage key) | ~$3 | remote AWS KMS ~$1 | remote KMS ~$1 | Cloud KMS ~$1 | Key Vault ~$1 |
| Public IPv4, DNS | ~$4 | ~$1 | incl. | ~$4 | ~$4 |
| Egress (≤ 100 GB) | ~$9 | incl. (20 TB) | incl. | ~$10 | ~$8 |
| Observability (Grafana Cloud free) | $0 | $0 | $0 | $0 | $0 |
| **Total, on demand** | **~$227** | **~$51** | **~$157** | **~$184** | **~$226** |
| With 1-year commitment | ~$180 (Compute Savings Plan) | n/a (already flat) | n/a | ~$150 (CUD) | ~$170 (reservation) |

Managed database, for comparison (§2): RDS for PostgreSQL `db.m7g.large` (2 vCPU / 8 GB) with
200 GB gp3 is about $180 a month single-AZ and about $360 Multi-AZ, on top of an app host that could
then shrink to `m7i.large` (~$88). Net: **+$90 to +$270 a month** for managed Postgres at v1 size,
which is why self-hosted (2A) is the default until an SLA or an auditor requires otherwise.

Reading of the numbers: the reference AWS setup costs about four times Hetzner for the same machine.
AWS remains the reference because its controls (KMS, SSM, IAM, CloudTrail) shorten enterprise
security reviews; Hetzner (or any equivalent) is the supported low-cost option for cost-sensitive
customers, EU-sovereign deals, preview environments and internal tooling, and is the first non-AWS
provider stack to complete.

## Consequences

- Moving a deployment between providers is: provision a VM with `host-bootstrap`, restore Postgres
  from WAL-G (any S3-compatible store, the same restore runbook), write the env files, point DNS,
  switch `DEPLOY_MODE`. No code changes.
- The AWS stack moved to `infra/terraform/providers/aws` with unchanged resource addresses;
  re-initialise there with the same backend. Its plan shows in-place updates only (a tag and the SSM
  document), and new user data is ignored on the running host. References to `infra/terraform/*.tf`
  in earlier documents (ADR 0001) now mean `infra/terraform/providers/aws/*.tf`.
- `weir-deploy` (`infra/scripts/deploy.sh`) no longer requires the AWS CLI unless the config
  source is `ssm` or the registry is ECR. The SSM parameter `ghcr-pull` is still read as a fallback for `registry-pull`.
- Port 22 is open on hosts that use SSH deploys. Mitigated by key-only auth, a forced command, a
  pinned host key, a single sudo rule and a host-owned deploy script that treats the bundle as data
; narrowing the source (VPN, self-hosted runner) is a later
  hardening step.
- Off AWS, WAL-G uses static, bucket-scoped keys and client-side encryption; losing the libsodium key
  loses the backups, so it is escrowed off-host and exercised in the monthly restore drill.
- The OTel collector joins `egress` (ADR 0001 amended, §10).

## Follow-ups

- **SPEC change (needs a reviewed SPEC.md PR, CLAUDE.md rule 7):** SEC-03 "wrapped by an AWS KMS key
  via the EC2 instance role" becomes "wrapped by a key-encryption key held by a configured KMS (AWS
  KMS by default)"; NFR-05 "to S3" becomes "to S3-compatible object storage"; §7.1 "single EC2"
  becomes "single Linux VM (reference: EC2)". BUILD_PLAN §3.7 keeps EC2 as the reference.
- T3.3 implements `KekProvider` with `local-file` and `aws-kms` first; `gcp-kms`, `azure-keyvault`
  and `vault-transit` follow when a customer needs them, each with recorded fixtures and one live
  smoke test behind an env flag.
- Complete `providers/hetzner` when the first non-AWS environment is needed.
- Restore runbook (NFR-05 monthly drill) written once for any S3-compatible store.
- Later hardening: cosign image signing and verification on pull; object lock on production backup
  buckets; restricting SSH ingress to a VPN or self-hosted runner.
