# Weir on AWS: reference stack (Terraform / OpenTofu)

BUILD_PLAN §3.7, task T0.6, ADR 0002. The reference provider stack: one VPC with one public subnet,
one `m7i.xlarge` Ubuntu 24.04 host in `eu-west-2`, a 200 GB gp3 data volume at `/mnt/pgdata` with
daily Data Lifecycle Manager snapshots, an S3 backup bucket for WAL-G, two KMS keys, the instance
role, SSM, Route 53 records and the GitHub OIDC deploy role. The host itself is bootstrapped by the
provider-neutral `../../modules/host-bootstrap` (cloud-init); nothing on the host is AWS-specific
except the SSM config source, the instance role and the KMS-backed settings.

These files were written without being applied or validated by a Terraform binary. Run
`terraform fmt -check -recursive ../..` and `terraform validate` (or the `tofu` equivalents) before
the first plan. Terraform >= 1.10 or OpenTofu >= 1.10.

| File | Contents |
|---|---|
| `versions.tf` | Terraform and provider versions, S3 backend (partial), default tags, locals |
| `variables.tf` | Inputs; only `hosted_zone_name` and `github_repository` have no default |
| `network.tf` | VPC, public subnet, internet gateway, S3 gateway endpoint, security group (80/443 in, 22 only if `ssh_ingress_cidrs`) |
| `kms.tf` | `storage` key (EBS, bucket, SSM parameters) and `tenant-kek` (SEC-03) |
| `s3.tf` | Backup bucket: versioned, SSE-KMS, public access blocked, TLS only, lifecycle |
| `iam.tf` | Instance role (S3, KMS, SSM, ECR pull, Session Manager) and the DLM role |
| `ec2.tf` | `host_bootstrap` module, AMI lookup, instance (IMDSv2, hop limit 2), Elastic IP |
| `ebs.tf` | Data volume, attachment, DLM snapshot policy |
| `ssm.tf` | Deploy document run by the release workflow (`DEPLOY_MODE=ssm`) |
| `github.tf` | GitHub OIDC provider and the deploy role |
| `route53.tf` | `app.`, `api.`, `hooks.`, `mcp.` A records and a CAA record (`manage_dns = false` skips them; `terraform output dns_records` lists them for another DNS provider). Not yet the apex record for the website: add it by hand |
| `staging.tfvars.example`, `production.tfvars.example` | Inputs per environment; each environment has its own state key |

Production: `docs/runbooks/cut-over.md` (T8.7) has the full cut-over, from apply to `v1.0.0`.

## First apply (by hand, by an operator with admin rights)

Run everything from this directory (`infra/terraform/providers/aws`).

1. Create a state bucket (versioned, encrypted) and copy `backend.hcl.example` to `backend.hcl`.
2. Copy `staging.tfvars.example` to `staging.tfvars` and fill it in.
3. `terraform init -backend-config=backend.hcl`
4. `terraform plan -var-file=staging.tfvars -out=staging.plan`, review, then apply the plan.
5. Create the secrets as SecureString parameters with the storage key (values never enter state):
   ```sh
   KEY=$(terraform output -raw storage_kms_key_arn)
   aws ssm put-parameter --name /weir/staging/compose-env   --type SecureString --key-id "$KEY" --value file://compose-env
   aws ssm put-parameter --name /weir/staging/app-env       --type SecureString --key-id "$KEY" --value file://app-env
   aws ssm put-parameter --name /weir/staging/registry-pull --type SecureString --key-id "$KEY" --value 'none'
   ```
   `compose-env` follows `infra/compose/production.env.example`; `terraform output compose_env`
   gives the AWS lines (`WALG_S3_PREFIX`, `WALG_S3_SSE`, `WALG_S3_SSE_KMS_ID`, `WEIR_DOMAIN`) and
   `terraform output kek_settings` the tenant KEK settings for `app-env`. If the images are private,
   set `registry-pull` to `<user>:<token>` instead of `none` (for GHCR, a token with
   `read:packages`). ECR images need no `registry-pull`: deploy.sh logs in with the instance role.
6. In GitHub, create the environment `staging` (restrict it to `main`) with the variables listed at
   the top of `.github/workflows/release.yml` for `DEPLOY_MODE=ssm`, taken from `terraform output`.
7. Merge to `main`. The release workflow builds, scans and pushes the images, then deploys.

Shell access: `aws ssm start-session --target $(terraform output -raw instance_id)`.

## SSH deploys on AWS (optional)

SSM is the default on AWS because it needs no inbound port. To use the portable SSH path instead
(`DEPLOY_MODE=ssh`), set `deploy_ssh_public_key` and `ssh_ingress_cidrs` before the first apply (the
key is read by cloud-init at first boot; later changes need `bootstrap.sh` re-run on the host). The
host still reads its env files from SSM (`config_source = "ssm"`), so secrets stay in Parameter Store.

## Things to know

- `prevent_destroy` protects the data volume and the backup bucket. The instance ignores AMI and
  user data changes so a plan never replaces the running host by surprise.
- The data volume is formatted only if blank; the bootstrap never reformats it.
- DLM snapshots are crash-consistent and kept for 7 days; WAL-G base backups and WAL in S3 (35 days,
  NFR-05) are the point-in-time recovery path.
- The IMDS hop limit is 2 so containers on Docker bridge networks can use the instance role. The
  host firewall (`weir-metadata-guard`, `metadata_from_egress = true` here) lets only the
  compose `egress` network reach it; Caddy's `edge` network and Docker's default bridge are
  refused, and the sandbox has no route at all (docs/adr/0001-egress.md).
- The user data is the gzipped cloud-init document (`cloud_init_gzip_base64`): the bootstrap
  scripts, `weir-deploy` and the backup units would not fit AWS's 16 KiB limit as plain text.
- Bootstrap scripts, `weir-deploy` and the backup units are host-owned; releases never replace
  them (ADR 0002 section 6). After changing any of them, copy them to the host and re-run
  `bootstrap.sh` (Session Manager); the SSM deploy document needs `/usr/local/sbin/weir-deploy-bundle`
  from the current module.
- Moving from the pre-ADR-0002 layout (`infra/terraform/*.tf`) changes no resource addresses: run
  `terraform init -backend-config=backend.hcl` here with the same backend key. The plan shows in-place
  updates only: the `weir:repo-path` tag and the deploy document (`WEIR_CONFIG_SOURCE=ssm`).
  New user data is ignored on the running host.
