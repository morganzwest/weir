# Provider-neutral restore drill instance (T8.5, D-174). No providers, no resources: it only renders
# the cloud-init document a provider stack passes as user data to a throwaway drill instance.
# Works with Terraform and OpenTofu.

terraform {
  required_version = ">= 1.6.0"
}
