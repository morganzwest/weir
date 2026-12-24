# modules/host-bootstrap

Provider-neutral bootstrap of a Weir host (ADR 0002). It has no provider and creates no
resources: it renders one cloud-init document (`#cloud-config`) that every provider stack passes as
the VM's user data. Any VM with cloud-init and Ubuntu 24.04 (or Debian 12) works: AWS EC2, Hetzner
Cloud, DigitalOcean, OVHcloud, Azure, GCP, Scaleway, Proxmox.

What the host gets (`files/bootstrap.sh`, idempotent):

- Docker Engine and the compose plugin from Docker's apt repository (or, with
  `DOCKER_SOURCE=distro`, the distribution's `docker.io`, `docker-compose-v2` and `docker-buildx`), bounded json-file logs, `live-restore`.
- The Postgres data device formatted only on a positive "blank" probe (wipefs finds no signature
  and `blkid -p` agrees; a probe error stops the bootstrap) and mounted at `/mnt/pgdata`; Docker
  will not start if the mount is missing. With no device, the data stays on the root disk (dev hosts only).
- `/opt/weir/{releases,config}` and `/etc/weir/deploy.env` (`WEIR_ENV`,
  `WEIR_CONFIG_SOURCE`).
- `/usr/local/sbin/weir-deploy` (`infra/scripts/deploy.sh`) and
  `/usr/local/sbin/weir-deploy-bundle`, root-owned. The bundle entry point receives a release
  bundle on stdin, accepts only directories and regular files, and runs the host's
  `weir-deploy` on it as data; nothing from a release is executed on the host (ADR 0002
  section 6). The WAL-G backup units (`infra/systemd/`) are installed here too.
- `weir-metadata-guard` (systemd unit before Docker, `RequiredBy=docker.service`): an iptables
  rule in `DOCKER-USER` refuses 169.254.169.254 to every container network, except the compose
  `egress` network (bridge `weir-egress`) when `metadata_from_egress = true` (AWS).
- SSH hardening (keys only; `SSH_PASSWORD_AUTH=keep` leaves the host's password login as it is) and, when a deploy key is given, the `weir-deploy` user: no shell, not
  in the `docker` group, `restrict,command="/usr/local/bin/weir-deploy-ssh"` in
  `authorized_keys`, and a single sudo rule for `weir-deploy-bundle`.
- Optionally the AWS CLI and the SSM agent (AWS stacks with `config_source = "ssm"`).

## Use from a provider stack

```hcl
module "host_bootstrap" {
  source = "../../modules/host-bootstrap"

  environment           = var.environment
  data_device           = "/dev/disk/by-id/scsi-0HC_Volume_${hcloud_volume.pgdata.id}"
  config_source         = "file"
  deploy_ssh_public_key = var.deploy_ssh_public_key
}

resource "hcloud_server" "app" {
  # ...
  user_data = module.host_bootstrap.cloud_init
}
```

Outputs: `cloud_init` (plain `#cloud-config`) and `cloud_init_gzip_base64` (the same, gzipped, for
`user_data_base64` where user data is capped at 16 KiB, as on AWS; a precondition fails the plan if
it no longer fits).

| Input | Default | Meaning |
|---|---|---|
| `environment` | (required) | `WEIR_ENV` |
| `data_device` | `""` | stable `/dev/...` path of the data volume; empty = root disk |
| `data_mount` | `/mnt/pgdata` | mount point; `PGDATA_HOST_PATH` in compose-env |
| `config_source` | `file` | `file`: env files in `/opt/weir/config`; `ssm`: AWS Parameter Store |
| `install_aws_cli` | `false` | needed for `ssm` and ECR |
| `enable_ssm_agent` | `false` | AWS only |
| `metadata_from_egress` | `false` | let the compose `egress` network reach instance metadata (AWS instance role for WAL-G) |
| `deploy_ssh_public_key` | `""` | CI deploy key for `DEPLOY_MODE=ssh`; empty = no SSH deploys |

## Without Terraform

Copy `files/`, `infra/scripts/deploy.sh` and `infra/systemd/weir-walg-backup.*` into one
directory on the host and run as root (also the way to update them on a running host; cloud-init
runs only once):

```sh
install -d -m 0755 /etc/weir
echo 'ssh-ed25519 AAAA... ci-deploy' > /etc/weir/deploy_authorized_key   # optional
WEIR_ENV=staging DATA_DEVICE=/dev/disk/by-id/<data disk> bash bootstrap.sh
```

Two settings exist only here, not as module inputs; put them in `/etc/weir/bootstrap.env`
so every re-run keeps them:

| Setting | Default | Meaning |
|---|---|---|
| `DOCKER_SOURCE` | `docker` | `distro`: the distribution's own Docker packages, for releases Docker's repository does not cover yet (Ubuntu 26.04). The bootstrap refuses to switch a host that has the other source installed |
| `SSH_PASSWORD_AUTH` | `no` | `keep`: do not turn off password login (operator accounts on a host without a provider console key). Root still needs a key |
