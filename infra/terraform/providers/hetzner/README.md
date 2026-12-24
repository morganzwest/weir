# Weir on Hetzner Cloud (stub)

Status: planned, not written (ADR 0002). This is the low-cost alternative to `../aws` and the first
non-AWS stack to build when a customer or cost target needs it. Everything on the host is already
provider neutral; this directory only needs the cloud resources below.

## Resource mapping

| Concern | AWS reference (`../aws`) | Hetzner equivalent (provider `hetznercloud/hcloud`) |
|---|---|---|
| Host | `aws_instance` m7i.xlarge (4 vCPU, 16 GB) | `hcloud_server` CCX23 (4 dedicated vCPU, 16 GB), image `ubuntu-24.04` |
| Bootstrap | `module.host_bootstrap.cloud_init` as `user_data` | same module, same output, as `user_data` |
| Data volume | `aws_ebs_volume` 200 GB gp3 | `hcloud_volume` 200 GB (`format` unset; bootstrap formats it), `data_device = "/dev/disk/by-id/scsi-0HC_Volume_<id>"` |
| Volume snapshots | Data Lifecycle Manager | none for volumes; WAL-G is the backup (server backups do not cover volumes) |
| Firewall | security group 80/443 (+22 optional) | `hcloud_firewall` 80/443 tcp, 443 udp, 22 from `ssh_ingress_cidrs` |
| Public address | Elastic IP | `hcloud_primary_ip` (IPv4) attached to the server |
| Backups (WAL-G) | S3 bucket + SSE-KMS | Hetzner Object Storage (S3-compatible, created in the console; the provider has no bucket resource) or Cloudflare R2 / Backblaze B2; client-side encryption with `WALG_LIBSODIUM_KEY` |
| Tenant KEK (SEC-03) | AWS KMS via instance role | a remote KMS (AWS KMS with a scoped IAM user, GCP KMS, Azure Key Vault) or OpenBao transit; see ADR 0002 |
| Config and secrets | SSM Parameter Store (`config_source = "ssm"`) | `/opt/weir/config/*` (`config_source = "file"`), written by the operator or a secret manager |
| Deploys | SSM Run Command | SSH (`DEPLOY_MODE=ssh`, forced-command deploy key) |
| DNS | Route 53 | any DNS (`hcloud` DNS, Cloudflare, ...): A records for the domain itself (website), `app.`, `api.`, `hooks.`, `mcp.` and a CAA record |
| Admin access | SSM Session Manager | SSH with personal keys (`hcloud_ssh_key`), port 22 limited by the firewall |

## Sketch

```hcl
module "host_bootstrap" {
  source                = "../../modules/host-bootstrap"
  environment           = var.environment
  data_device           = "/dev/disk/by-id/scsi-0HC_Volume_${hcloud_volume.pgdata.id}"
  config_source         = "file"
  deploy_ssh_public_key = var.deploy_ssh_public_key
  # No instance role to protect: every container network is refused 169.254.169.254 (default).
}

resource "hcloud_volume" "pgdata" {
  name     = "weir-${var.environment}-pgdata"
  size     = 200
  location = var.location
  delete_protection = true
}

resource "hcloud_server" "app" {
  name         = "weir-${var.environment}"
  server_type  = "ccx23"
  image        = "ubuntu-24.04"
  location     = var.location
  user_data    = module.host_bootstrap.cloud_init
  firewall_ids = [hcloud_firewall.app.id]
  ssh_keys     = var.admin_ssh_key_ids
  delete_protection  = true
  rebuild_protection = true
  lifecycle { ignore_changes = [user_data, image] }
}

resource "hcloud_volume_attachment" "pgdata" {
  volume_id = hcloud_volume.pgdata.id
  server_id = hcloud_server.app.id
  automount = false
}
```

State can live in any S3-compatible bucket (`backend "s3"` with `endpoints.s3`,
`skip_credentials_validation`, `use_path_style`) or in Terraform Cloud / an HTTP backend.
