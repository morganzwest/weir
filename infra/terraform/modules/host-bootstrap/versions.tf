# Provider-neutral host bootstrap (ADR 0002). No providers, no resources: it only renders the
# cloud-init document every provider stack passes as user data. Works with Terraform and OpenTofu.

terraform {
  required_version = ">= 1.6.0"
}
