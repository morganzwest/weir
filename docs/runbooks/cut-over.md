# Runbook: production cut-over and v1.0.0

> Written when this repository deployed itself from GitHub Actions. It no longer does, so read
> each GitHub deploy step as "run your own deploy". The self-hosting guide will replace this page.

BUILD_PLAN T8.7 (milestone M8, "release gate passed on production"). Design: ADR 0002
(provider-neutral host).

Steps marked **OWNER** need the owner's cloud, DNS, GitHub or production credentials. Nothing in this
repository runs them: Terraform here has never been applied, no DNS record has been created and no
tag has been pushed. Steps without the mark can be run by anyone with a checkout and Docker.

Expect about three hours, most of it waiting for DNS and the first backup.

| Phase | What | Who |
|---|---|---|
| 0 | Go or no-go on the release commit | engineer |
| 1 | Terraform apply (EC2, EBS, Elastic IP, S3, KMS, IAM, security group, SSM) | **OWNER** |
| 2 | Secrets in SSM, GitHub environment `production` | **OWNER** |
| 3 | DNS records | **OWNER** |
| 4 | Deploy, TLS certificates | **OWNER** |
| 5 | Seed the reference tenant | **OWNER** |
| 6 | Release gate against production | **OWNER** (engineer can drive) |
| 7 | First backup and restore drill | **OWNER** |
| 8 | Tag v1.0.0 | **OWNER** |

Values used below:

| Name | Example | Where it comes from |
|---|---|---|
| `$DOMAIN` | `weirlabs.ai` | `stack_domain` in `production.tfvars` (`terraform output -raw stack_domain`) |
| `$SHA` | 40-character commit SHA | the release commit on `main` |
| `$IMAGE_PREFIX` | `ghcr.io/your-github-org` | where `release.yml` pushes the images |

## 0. Go or no-go (on the release commit)

Pick `$SHA`: a commit on `main` whose `Release` workflow is green (CI, images pushed as `:$SHA` and
`postgres:16-$SHA`, staging deploy and smoke test).

1. Full release gate on that commit, on a laptop or a runner with Docker (SPEC §12 item 1):
   ```sh
   git checkout "$SHA"
   pnpm i --frozen-lockfile
   pnpm test:gate            # fresh stack, migrate, seed, journeys 1 to 4
   pnpm test:gate -- --down
   ```
   It must pass first time (one worker, no retries). These journeys need the fake models, the partner
   stub, Mailpit and database access, which production does not have; phase 6 checks production
   itself.
2. Other release-gate items, already green for this phase: tenant isolation (`pnpm check`), chaos and
   load (`docs/runbooks/load-test.md`, `docs/perf/results.md`), accessibility (`apps/console/e2e/a11y-sweep.spec.ts`,
   `keyboard-journeys.spec.ts`), restore drill (`docs/runbooks/restore.md`).
3. Infrastructure checks, no credentials needed:
   ```sh
   # Terraform: format and validate without a backend (or the hashicorp/terraform image, below)
   terraform -chdir=infra/terraform fmt -check -recursive
   terraform -chdir=infra/terraform/providers/aws init -backend=false && \
     terraform -chdir=infra/terraform/providers/aws validate
   # The same in Docker; mount infra/, the modules read ../../../scripts and ../../../systemd:
   docker run --rm -v "$PWD/infra:/infra" -w /infra/terraform/providers/aws --entrypoint sh \
     hashicorp/terraform:latest -c 'TF_DATA_DIR=/tmp/tf terraform init -backend=false >/dev/null && TF_DATA_DIR=/tmp/tf terraform validate'
   # Caddy: the production Caddyfile parses and has exactly one issuer (Let's Encrypt)
   docker run --rm -e WEIR_DOMAIN="$DOMAIN" -e ACME_EMAIL=ops@morganwest.me \
     -v "$PWD/infra/compose/Caddyfile:/etc/caddy/Caddyfile:ro" caddy:2.11.9-alpine \
     caddy validate --config /etc/caddy/Caddyfile
   ```

Write down `$SHA` and the image digests (`docker buildx imagetools inspect $IMAGE_PREFIX/weir-web:$SHA`
and the same for api, engine, sandbox, embeddings, migrate, postgres). They go in the tag message in phase 8.

## 1. Terraform apply (OWNER)

From `infra/terraform/providers/aws`, as an operator with admin rights in the production account.
Production has its own state; it never shares a state file with staging.

1. **OWNER**: state bucket. Reuse the staging one or create one (versioned, encrypted, public access
   blocked). Copy `backend.hcl.example` to `backend.production.hcl` and set
   `key = "weir/production/terraform.tfstate"`.
2. **OWNER**: copy `production.tfvars.example` to `production.tfvars` and fill it in: the domain
   (`hosted_zone_name`, `stack_domain`), `manage_dns`, `github_repository`,
   `create_github_oidc_provider = false` when staging already lives in the same account, and
   `restore_drill_postgres_image` (the gated `weir-postgres:16-$SHA`; the example already sets
   `restore_drill_enabled = true`, which phase 7 needs).
3. **OWNER**:
   ```sh
   terraform init -reconfigure -backend-config=backend.production.hcl
   terraform plan -var-file=production.tfvars -out=production.plan
   ```
   Review the plan. Expect only creations: VPC, subnet, internet gateway, S3 endpoint, security
   group (80/tcp, 443/tcp, 443/udp in; 22 closed), two KMS keys, the backup bucket, the instance role
   and profile, the DLM role and policy, the instance, the 200 GB data volume and its attachment, the
   Elastic IP, the SSM deploy document, the GitHub deploy role, the restore drill resources and,
   with `manage_dns = true`, four A records and one CAA record.
4. **OWNER**: `terraform apply production.plan`.
5. Record the outputs (none is a secret):
   ```sh
   terraform output                      # instance_id, public_ip, stack_domain, backup_bucket, ...
   terraform output -json compose_env    # AWS lines for compose-env
   terraform output -json kek_settings   # tenant KEK lines for app-env
   terraform output -json dns_records    # records to create when manage_dns = false
   ```

The host boots, runs cloud-init (`modules/host-bootstrap`): Docker, the AWS CLI, the SSM agent, the
data volume at `/mnt/pgdata`, `weir-deploy` and the WAL-G timer. Check it in Session Manager:
`aws ssm start-session --target "$(terraform output -raw instance_id)"`, then
`sudo cloud-init status --wait` (expect `done`).

## 2. Secrets and the GitHub environment (OWNER)

Secrets never enter Terraform state or the repository.

1. **OWNER**: write `compose-env` from `infra/compose/production.env.example`, on a trusted machine,
   mode 0600, then delete the local copy after upload:
   - `IMAGE_PREFIX`, `POSTGRES_TAG=16-$SHA`;
   - `WEIR_DOMAIN=$DOMAIN`, `ACME_EMAIL` (a monitored mailbox);
   - `ACME_CA=https://acme-staging-v02.api.letsencrypt.org/directory` for the first deploy only
     (phase 4 removes it);
   - every password and secret from `openssl rand -hex 32` (`BETTER_AUTH_SECRET`:
     `openssl rand -base64 48`); keep a copy of each in the owner's password manager;
   - the AWS lines from `terraform output compose_env`;
   - `BETTER_AUTH_URL=https://app.$DOMAIN`, `SMTP_URL`, `EMAIL_FROM` (a real relay; sign-up and
     invitations send email);
   - `WEIR_ENVIRONMENT=production` and, if telemetry is exported,
     `OTEL_COLLECTOR_CONFIG=otel-collector.otlp.yaml` with the backend values
     (`docs/runbooks/observability.md`).
2. **OWNER**: write `app-env` with the lines from `terraform output kek_settings`. Do not set
   `WEIR_MODEL_PROVIDERS=fake` or `WEIR_ALLOW_FAKE_MODELS`: production uses real provider keys
   connected in Settings. For browser alerts (optional), add `WEIR_VAPID_PUBLIC_KEY` and
   `WEIR_VAPID_PRIVATE_KEY` from a new pair (`docs/runbooks/secrets-rotation.md` §8); without
   them browser alerts are hidden. Approval alert emails use the same `SMTP_URL` and
   `EMAIL_FROM` as sign-in email, read by the engine as well as web.
   Optional: to offer "Connect with HubSpot", add the lines in
   `docs/runbooks/hubspot-app.md` section 2.
3. **OWNER**: upload them (SecureString with the storage key):
   ```sh
   KEY=$(terraform output -raw storage_kms_key_arn)
   aws ssm put-parameter --name /weir/production/compose-env   --type SecureString --key-id "$KEY" --value file://compose-env
   aws ssm put-parameter --name /weir/production/app-env       --type SecureString --key-id "$KEY" --value file://app-env
   aws ssm put-parameter --name /weir/production/registry-pull --type SecureString --key-id "$KEY" --value 'none'
   ```
   (`registry-pull` is `<user>:<token>` with `read:packages` if the images are private.)
4. **OWNER**: in your own private deploy pipeline (this repository has none), for example a GitHub environment `production`: deployment branches `main` only,
   required reviewers (the owner), and these
   variables for `DEPLOY_MODE=ssm`: `AWS_DEPLOY_ROLE_ARN`
   (`github_deploy_role_arn`), `AWS_REGION`, `DEPLOY_INSTANCE_ID` (`instance_id`), `DEPLOY_DOCUMENT`
   (`deploy_document_name`), `RELEASE_BUCKET` (`backup_bucket`), `WEIR_DOMAIN` (`stack_domain`).

## 3. DNS (OWNER)

Caddy needs `$DOMAIN` itself (the website) and `app.`, `api.`, `hooks.` and `mcp.$DOMAIN` to resolve to the Elastic IP before it can
get certificates (HTTP-01 and TLS-ALPN-01).

- `manage_dns = true`: Terraform created the A records (TTL 300) and the CAA record. Nothing to do.
- `manage_dns = false`: **OWNER** creates every record in `terraform output -json dns_records` at the
  DNS provider. Turn off any provider proxy (for example Cloudflare's orange cloud): Caddy must
  terminate TLS itself.
- **OWNER**: if the names already existed (a previous site), lower their TTL to 300 a day before.
- **OWNER**: if the CAA record sits on a zone apex that already has CAA records, merge them: the
  apex must allow `letsencrypt.org`, or no certificate is issued.

Check from outside AWS:
```sh
for h in app api hooks mcp; do dig +short "$h.$DOMAIN" A; done     # the Elastic IP, four times
dig +short "$DOMAIN" CAA                                            # 0 issue "letsencrypt.org"
```

## 4. Deploy and TLS (OWNER)

1. **OWNER**: GitHub, Actions, *Deploy production*, *Run workflow* with `sha = $SHA`; approve the
   environment. The job checks the commit is on `main`, uploads the release bundle, runs the SSM
   deploy document (pull, migrate, `up --wait`, rollback on failure) and checks `/health` on all
   four hosts.
2. With `ACME_CA` on the staging directory, Caddy now holds staging certificates (untrusted, so the
   job's `curl` fails on the first deploy: that is expected). Check issuance worked for all four
   names, in Session Manager:
   ```sh
   cd /opt/weir && sudo docker compose logs caddy | grep -E 'certificate obtained|error' | tail
   ```
   Expect `certificate obtained successfully` four times and no errors. If something fails (DNS,
   CAA, port 80 blocked), fix it and redeploy: the staging CA's limits allow many retries, the
   production CA's do not (5 failed validations per name per hour).
3. **OWNER**: remove the `ACME_CA` line from `compose-env` (`aws ssm put-parameter ... --overwrite`),
   then run *Deploy production* again with the same `$SHA`. Caddy now gets Let's Encrypt production
   certificates. The smoke test must pass.
4. Check TLS from outside:
   ```sh
   for h in app api hooks mcp; do
     curl -sS -o /dev/null -w "$h %{http_code} %{ssl_verify_result}\n" "https://$h.$DOMAIN/health"
   done                                                          # 200 0, four times
   curl -sI "http://app.$DOMAIN/" | head -1                      # 308 to https
   ```

## 5. Seed the reference tenant (OWNER)

`pnpm db:seed` runs from a checkout of `$SHA` on the operator's machine against production Postgres
through a short-lived tunnel. Postgres publishes no port and sits on an internal network, so the
tunnel is a socat container on the host, bound to the host's loopback and reached through Session
Manager port forwarding. The seed's sealed secrets use the production tenant KEK (AWS KMS), so the
operator's AWS identity needs `kms:Encrypt`, `kms:Decrypt` and `kms:GenerateDataKey` on
`tenant_kek_arn` (an admin has them).

1. **OWNER**, on the host (Session Manager):
   ```sh
   sudo docker run -d --rm --name weir-seed-tunnel -p 127.0.0.1:15432:5432 \
     alpine/socat tcp-listen:5432,fork,reuseaddr tcp-connect:postgres:5432
   sudo docker network connect weir_internal weir-seed-tunnel
   ```
2. **OWNER**, on the operator's machine:
   ```sh
   aws ssm start-session --target "$INSTANCE_ID" \
     --document-name AWS-StartPortForwardingSession \
     --parameters portNumber=15432,localPortNumber=15432
   ```
3. **OWNER**, in another terminal on the operator's machine, from the checkout of `$SHA`. Type the
   secrets into the shell (never into `.env`); `WEIR_APP_PASSWORD` is the one in `compose-env`:
   ```sh
   export NODE_ENV=production
   export DATABASE_URL="postgres://weir_app:$WEIR_APP_PASSWORD@127.0.0.1:15432/weir"
   export BETTER_AUTH_URL="https://app.$DOMAIN"
   export WEIR_KEK_PROVIDER=aws-kms WEIR_KEK_AWS_KEY_ID="<tenant_kek_arn>" AWS_REGION=eu-west-2
   export SEED_OWNER_EMAIL="<the owner's real work email>"
   read -rs SEED_OWNER_PASSWORD && export SEED_OWNER_PASSWORD     # 16+ characters, password manager
   pnpm db:seed                      # no --traffic, no --demo-stub in production
   ```
   The seed is idempotent; it prints IDs and counts, never secrets.
4. **OWNER**: close the tunnel: stop the port forward, then on the host
   `sudo docker rm -f weir-seed-tunnel`.
5. **OWNER**, in the console at `https://app.$DOMAIN`, signed in as the owner:
   - turn on two-factor for the owner (`/two-factor/setup`) and keep the authenticator secret and
     recovery codes in the password manager: the production gate signs in with it;
   - Settings, Security: turn on *Require two-factor* for the organisation;
   - Settings, Members: the seeded sample members share the owner's password. Remove the ones that
     are not real people, or invite real people in their place;
   - Developers, API keys: revoke the seeded sample keys (their secrets were never kept);
   - Settings, Model providers: connect the real provider keys the agents use (until then agent
     turns fail with a provider error; nothing else depends on them).

## 6. Release gate against production (OWNER)

The production gate (`apps/console/e2e-gate/production.prod.ts`) runs from any machine with the
checkout of `$SHA` and Chromium (`pnpm --filter @weir/console exec playwright install chromium`).
It needs no database, Docker or cloud access, only the public hosts and the owner's sign-in:

```sh
export GATE_OWNER_EMAIL="<owner email>"
read -rs GATE_OWNER_PASSWORD && export GATE_OWNER_PASSWORD
read -rs GATE_OWNER_TOTP_SECRET && export GATE_OWNER_TOTP_SECRET   # the authenticator secret (base32)
pnpm test:gate -- --production "$DOMAIN"
```

What it checks, one worker, no retries:

| Check | Evidence |
|---|---|
| `app.`, `api.`, `hooks.`, `mcp.` healthy over TLS with a valid certificate | `/health` 200 on each |
| The website on `$DOMAIN` over TLS | home page 200; "Sign in" goes to `app.$DOMAIN` |
| Edge headers | HSTS, `nosniff`, no `Server`, JSON-only CSP on api and hooks |
| Port 80 only redirects | `http://` answers 308 to `https://` |
| Public API and MCP refuse anonymous calls | 401 problem details with `WWW-Authenticate: Bearer` |
| Owner signs in with two-factor through Caddy | lands on Overview; refuses to pass if two-factor is off |
| Live stream through the proxy | Overview's live indicator reaches `live` |
| Reference tenant present | Guest Experience agent, Early check-in request flow |
| Accessibility | axe on Overview, light and dark, 1440 px and 360 px |
| Ledger | *Verify integrity* says *Chain intact* (adds one `ledger.verified` entry) |

It leaves one sign-in and one `ledger.verified` entry, as a person would. The HTML report is in
`apps/console/playwright-report-production/` (git-ignored; screenshots may show tenant data, so do not
share it outside the team). Traces are off.

Rehearsal without production (the TLS and header checks are skipped on plain HTTP):
```sh
GATE_WEB_URL=http://127.0.0.1:3000 GATE_API_URL=http://127.0.0.1:3001 \
GATE_OWNER_EMAIL=morgan.west@nqg.example GATE_OWNER_PASSWORD=weir-demo-password \
pnpm test:gate -- --production weirlabs.ai
```

## 7. First backup and restore drill (OWNER)

1. **OWNER**: trigger the first base backup instead of waiting for 02:15 UTC, in Session Manager:
   `sudo systemctl start weir-walg-backup.service && sudo journalctl -u weir-walg-backup -n 20`.
2. **OWNER**: run the restore drill against the production bucket (`docs/runbooks/restore.md`,
   section 3). It must pass within the RTO before customers are invited.

## 8. Tag v1.0.0 (OWNER)

Only after phases 6 and 7 pass.

```sh
git tag -a v1.0.0 "$SHA" -F - <<EOF
Weir 1.0.0

Release gate: pnpm test:gate passed on $SHA (<date>); production gate passed on $DOMAIN (<date>).
Production runs images :$SHA:
  weir-web      sha256:...
  weir-api      sha256:...
  weir-engine   sha256:...
  weir-sandbox  sha256:...
  weir-embeddings sha256:...
  weir-migrate  sha256:...
  weir-postgres 16-$SHA sha256:...
EOF
git push origin v1.0.0
```

Pushing the tag runs `release.yml`, which builds and scans the same commit again but pushes nothing
it built: it adds the `:v1.0.0` tag to the existing `:$SHA` digest of each app image, so
`:$SHA`, `:v1.0.0` and the digests in the tag message are the same gated images. Check it:
`docker buildx imagetools inspect <IMAGE_PREFIX>/weir-web:v1.0.0` shows the `weir-web` digest
above. Production keeps running and redeploying the gated `:$SHA` images; deploy by SHA,
never from the `v1.0.0` tag.

## Rollback

- Deploy failure: `weir-deploy` restores the previous files and release by itself.
- Bad release after the gate: run *Deploy production* with the previous good `$SHA`. Migrations are
  forward only; a release whose migration must be undone needs a restore (`docs/runbooks/restore.md`).
- Abandon the cut-over before customers: `terraform destroy` is blocked by `prevent_destroy` on the
  data volume and the bucket, deliberately. Remove those two from state by hand only if the data is
  meant to go.

## After cut-over

- Watch the dashboards and alerts (`docs/runbooks/observability.md`) for the first 24 hours.
- Run the load test on the reference host only against a staging copy, never production
  (`docs/runbooks/load-test.md`).
- Put the monthly restore drill in the calendar (`docs/runbooks/restore.md`, section 3).
