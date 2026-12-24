# ADR 0001: Outbound network egress for the production Compose stack

- **Status:** Accepted (T0.6). Revisit when a service gains or loses a need for the internet.
- **Date:** 2026-12-05
- **Requirements:** SEC-05 (sandbox has no network except the capability callback), SPEC §7.1 (networks), NFR-05 (WAL archiving to S3), SEC-03 (KMS through the instance role)
- **Implemented in:** `infra/compose/docker-compose.yml`, `infra/terraform/modules/host-bootstrap/files/weir-metadata-guard` (instance metadata firewall rule)

## Context

The production skeleton in BUILD_PLAN §3.6 declares three networks: `edge` (normal bridge), `internal` (`internal: true`) and `sandbox_net` (`internal: true`). Docker gives an `internal: true` network no gateway, so a container attached only to internal networks cannot reach anything outside the host: not the internet, not AWS APIs and not the EC2 instance metadata service (IMDS) that hands out the instance role credentials.

With the skeleton as written:

| Service | Needs outbound | Reached it in the skeleton? |
|---|---|---|
| `caddy` | Let's Encrypt (ACME) | yes, via `edge` |
| `web` | Better Auth email, OAuth/SAML IdPs, KMS (SEC-03) | yes, via `edge` (by accident) |
| `api` | KMS, IdPs, later outbound webhooks | yes, via `edge` (by accident) |
| `engine` | model providers, connectors, HTTP steps, KMS, S3 | **no**: `internal` + `sandbox_net` only |
| `postgres` | S3 + KMS for `archive_command = 'wal-g wal-push %p'` (NFR-05) | **no**: `internal` only |
| `walg` (base backups) | S3 + KMS | not in the skeleton |
| `otel-collector` | an external trace backend, once chosen | **no** (not needed yet) |
| `sandbox` | nothing (SEC-05) | correctly no |

So the skeleton breaks agent turns, HTTP steps and WAL archiving, and gives `web` and `api` egress only as a side effect of sharing a network with Caddy. Attaching `engine` (and `postgres`) to `edge`, the other option the build plan mentions, would put the database and the worker that holds provider keys on the same network segment as the internet-facing proxy.

## Decision

Add a fourth network, `egress`: a normal bridge network (not internal) that no service publishes ports on. **Membership of `egress` is the explicit grant of outbound internet access.** Every other application network is either internal or exists only for Caddy.

| Network | `internal` | Members | Purpose |
|---|---|---|---|
| `edge` | no (Docker needs a gateway to publish Caddy's ports 80/443) | caddy, web, api | inbound HTTP from Caddy to the two HTTP apps only; Caddy's ACME egress. Not instance metadata (host firewall, rule 6) |
| `egress` | no (bridge name fixed to `weir-egress`) | web, api, engine, postgres, walg, otel-collector (ADR 0002) | outbound internet, AWS APIs (S3, KMS, SSM) and, on AWS only, IMDS |
| `internal` | yes | web, api, engine, postgres, walg, migrate, otel-collector | service to service: database, OTLP |
| `sandbox_net` | yes | engine, sandbox | engine calls `sandbox:8080`; the sandbox's capability callback goes to the engine |

Rules that follow from this:

1. `sandbox` is attached to `sandbox_net` only. It has no route off the host, cannot reach IMDS (so it can never obtain instance role credentials), cannot reach Postgres and cannot reach `web`, `api` or Caddy. SEC-05 holds by construction, not by firewall rules.
2. `caddy` is attached to `edge` only, so of the other containers it can reach `web` and `api` and nothing else: not Postgres, not the engine, not the collector. `edge` has a gateway (Docker needs one to publish ports), so Caddy does reach the internet (ACME needs it); it does not reach instance metadata (rule 6).
3. `postgres` publishes no ports. It joins `egress` only so the WAL-G `archive_command` and the `walg` backup job can reach S3 and KMS. Members of `egress` can also reach Postgres on it, but every one of them is already on `internal`, so this widens nothing.
4. `otel-collector` stays internal-only until a trace backend outside the host is chosen; adding that backend means adding the collector to `egress` in the same change.
5. A new service gets `egress` only if it needs the internet, and the PR says why.
6. Instance metadata (169.254.169.254) is a host firewall decision, not a network-membership side effect. Any Docker network with a gateway (`edge`, Docker's default bridge) could otherwise reach it, and on AWS it hands out the instance role's credentials. `weir-metadata-guard` (host-bootstrap; a systemd unit that runs before Docker on every boot, and without which Docker does not start) puts a rule in `DOCKER-USER` that refuses forwarded traffic to 169.254.169.254 from every container network. The one exception is the `egress` bridge (`weir-egress`), and only where `metadata_from_egress = true` (the AWS stack, for WAL-G's instance-role credentials); other providers refuse it everywhere.

## Consequences

- Agent turns, HTTP steps, connectors, KMS envelope encryption and WAL archiving work.
- On AWS the instance role is reachable through IMDS from every `egress` member. Terraform sets the IMDSv2 hop limit to 2 so containers on bridge networks can use it at all (the default of 1 blocks containers). The role is scoped to the backup bucket, the two KMS keys and the `/weir/<env>/` SSM parameters (see `infra/terraform/providers/aws/iam.tf`). Containers not on `egress` cannot reach IMDS: `sandbox` and `migrate` are on internal networks with no route off the host, and `caddy` (on `edge`, which has a gateway) is refused by the host firewall rule (rule 6). An earlier version of this ADR said network membership alone kept IMDS from non-`egress` containers; that was false for `edge`.
- This is coarse egress control: an `egress` member can reach any internet host. Per-destination allow-listing (an egress proxy such as Squid or Envoy with a domain allow-list, or VPC-level DNS firewall) is the upgrade path if connectors or HTTP steps need tighter control, for example to block requests to private ranges (SSRF). HTTP steps must still apply their own SSRF checks in application code; this ADR does not replace them.
- The sandbox cannot reach the OpenTelemetry collector either, so production runs it with `OTEL_SDK_DISABLED=true`; sandbox calls are traced from the engine side (the client span around `POST /execute`). If sandbox-internal spans are needed for NFR-10, the options are to return them in the execute response for the engine to export, or to attach the collector to `sandbox_net`; either is a separate, reviewed change to SEC-05's boundary.
- The security group allows all outbound traffic from the instance; restricting it by destination is not practical for model providers and customer connectors, so egress control lives at the container network layer as above.

## Alternatives considered

- **Attach `engine` to `edge`** (the build plan's first suggestion). Works, but puts the engine on Caddy's segment, so a compromised Caddy can reach engine health ports and any future engine listener; Postgres would still have no egress for WAL-G. Rejected.
- **Make `internal` a normal network.** Simplest, but then the sandbox's isolation depends on remembering never to attach it to `internal`, and Caddy-adjacent services gain paths to Postgres. Rejected.
- **Egress HTTP proxy now.** Strongest control, but providers and connectors are not known yet, it is one more moving part on the single host (D4), and Node's `fetch` needs explicit proxy configuration per client. Deferred; see Consequences.
- **Run WAL-G on the host instead of in containers.** Avoids giving Postgres egress, but `archive_command` runs inside the Postgres container, so it would need a host socket or shared spool directory plus a host daemon. Rejected for complexity.
