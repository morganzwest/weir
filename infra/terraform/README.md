# Weir infrastructure as code

Provider-neutral layout (ADR 0002, `docs/adr/0002-vendor-agnostic-infrastructure.md`). Works with
Terraform >= 1.10 and OpenTofu >= 1.10. Nothing here is applied by automation.

```
infra/terraform/
  modules/
    host-bootstrap/     cloud-init for any Linux VM: Docker, data volume, deploy entry point, SSH
                        hardening. Shared by every provider stack; also runs by hand.
    restore-drill/      cloud-init for a throwaway restore drill instance (T8.5,
                        docs/runbooks/restore.md)
  providers/
    aws/                reference stack (EC2, EBS, S3, KMS, SSM, Route 53, GitHub OIDC)
    hetzner/            stub: resource mapping and plan for a Hetzner Cloud stack
```

A provider stack owns only what differs between clouds: the VM, its data volume, firewall, DNS
records, the bucket for WAL-G and (where the cloud has one) the KMS key and an identity for the host.
Everything that runs on the host (Docker Compose stack, Caddy, WAL-G, OTel collector, weir-deploy) is
identical on every provider and configured through `/opt/weir/.env` (template:
`infra/compose/production.env.example`).

To add a provider, copy the shape of `providers/aws`: create the VM with
`user_data = module.host_bootstrap.cloud_init` (or `cloud_init_gzip_base64` where user data is limited to 16 KiB, as on AWS), attach a data volume and pass its stable device path
as `data_device`, open 80/443 (and 22 for SSH deploys), point the domain itself (the website), `app.`, `api.`, `hooks.` and `mcp.`
at the VM, and output the values compose-env needs.

Each provider directory has its own state (`backend.hcl`, `*.tfvars`, both git-ignored).
