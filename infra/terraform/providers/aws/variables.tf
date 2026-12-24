variable "environment" {
  description = "Environment name; used in resource names, tags, SSM paths and the default DNS name."
  type        = string
  default     = "staging"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,19}$", var.environment))
    error_message = "environment must be 2-20 lower-case letters, digits or '-', starting with a letter."
  }
}

variable "aws_region" {
  description = "AWS region (BUILD_PLAN §3.7: eu-west-2)."
  type        = string
  default     = "eu-west-2"
}

variable "availability_zone" {
  description = "Availability zone for the subnet, the instance and the data volume (must be the same)."
  type        = string
  default     = "eu-west-2a"
}

variable "vpc_cidr" {
  description = "CIDR block of the VPC."
  type        = string
  default     = "10.40.0.0/16"
}

variable "public_subnet_cidr" {
  description = "CIDR block of the single public subnet the instance runs in."
  type        = string
  default     = "10.40.0.0/24"
}

variable "instance_type" {
  description = "EC2 instance type (BUILD_PLAN §3.7: m7i.xlarge, 4 vCPU, 16 GB)."
  type        = string
  default     = "m7i.xlarge"
}

variable "root_volume_size_gb" {
  description = "Root volume size in GB (gp3): OS, Docker images and container logs."
  type        = number
  default     = 40
}

variable "data_volume_size_gb" {
  description = "Postgres data volume size in GB (gp3), mounted at /mnt/pgdata."
  type        = number
  default     = 200
}

variable "data_volume_iops" {
  description = "Provisioned IOPS of the data volume (gp3 baseline is 3000)."
  type        = number
  default     = 3000
}

variable "data_volume_throughput" {
  description = "Provisioned throughput of the data volume in MiB/s (gp3 baseline is 125)."
  type        = number
  default     = 125
}

variable "snapshot_time_utc" {
  description = "Daily EBS snapshot time of the data volume (HH:MM, UTC). Kept apart from the 02:15 WAL-G base backup."
  type        = string
  default     = "03:30"

  validation {
    condition     = can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", var.snapshot_time_utc))
    error_message = "snapshot_time_utc must be HH:MM in 24-hour UTC."
  }
}

variable "snapshot_retention_count" {
  description = "Number of daily data volume snapshots Data Lifecycle Manager keeps."
  type        = number
  default     = 7

  validation {
    condition     = var.snapshot_retention_count >= 1 && var.snapshot_retention_count <= 1000
    error_message = "snapshot_retention_count must be between 1 and 1000."
  }
}

variable "backup_noncurrent_version_days" {
  description = "Days S3 keeps overwritten or deleted backup objects (protection against accidental deletion). WAL-G itself enforces the 35-day backup retention."
  type        = number
  default     = 7
}

variable "release_bundle_retention_days" {
  description = "Days S3 keeps deploy bundles under releases/."
  type        = number
  default     = 90
}

variable "hosted_zone_name" {
  description = "Parent DNS zone, e.g. weirlabs.ai: an existing public Route 53 hosted zone when manage_dns is true, else the zone at your DNS provider."
  type        = string
}

variable "manage_dns" {
  description = "Create the app., api., hooks., mcp. A records and the CAA record in Route 53. False when the zone lives at another DNS provider: add the records from the dns_records output there by hand."
  type        = bool
  default     = true
}

variable "stack_domain" {
  description = "Domain the stack is served under (app., api., hooks., mcp. are created below it). Defaults to <environment>.<hosted_zone_name>."
  type        = string
  default     = ""
}

variable "acme_ca_domain" {
  description = "Certificate authority allowed by the CAA record on the stack domain (Caddy uses Let's Encrypt). Empty string skips the CAA record."
  type        = string
  default     = "letsencrypt.org"
}

variable "github_repository" {
  description = "GitHub repository (owner/name) whose release workflow may deploy this environment through OIDC."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must look like owner/name."
  }
}

variable "create_github_oidc_provider" {
  description = "Create the GitHub Actions OIDC identity provider. Set false if the account already has one."
  type        = bool
  default     = true
}

variable "termination_protection" {
  description = "Protect the instance from API termination."
  type        = bool
  default     = true
}

variable "deploy_ssh_public_key" {
  description = "Public half of the CI deploy key for DEPLOY_MODE=ssh. Empty (default) keeps deploys on SSM only. Read at first boot only (user data changes are ignored)."
  type        = string
  default     = ""
}

variable "ssh_ingress_cidrs" {
  description = "IPv4 CIDRs allowed to reach port 22 (SSH deploys). Empty (default) keeps port 22 closed; SSM needs no inbound port."
  type        = list(string)
  default     = []
}
