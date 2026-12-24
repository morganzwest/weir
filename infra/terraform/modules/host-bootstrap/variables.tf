variable "environment" {
  description = "Environment name (WEIR_ENV on the host)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,19}$", var.environment))
    error_message = "environment must be 2-20 lower-case letters, digits or '-', starting with a letter."
  }
}

variable "data_device" {
  description = "Stable path of the block device that holds the Postgres data (e.g. /dev/disk/by-id/...). Empty keeps the data on the root disk (small or dev hosts only)."
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^(/dev/[A-Za-z0-9/_.:-]+)?$", var.data_device))
    error_message = "data_device must be empty or a /dev/... path."
  }
}

variable "data_mount" {
  description = "Mount point of the data device; PGDATA_HOST_PATH in compose-env."
  type        = string
  default     = "/mnt/pgdata"

  validation {
    condition     = can(regex("^/[A-Za-z0-9/_.-]+$", var.data_mount))
    error_message = "data_mount must be an absolute path."
  }
}

variable "config_source" {
  description = "Where infra/scripts/deploy.sh reads compose-env, app-env and registry-pull: file (/opt/weir/config, any provider) or ssm (AWS Parameter Store)."
  type        = string
  default     = "file"

  validation {
    condition     = contains(["file", "ssm"], var.config_source)
    error_message = "config_source must be file or ssm."
  }
}

variable "install_aws_cli" {
  description = "Install the AWS CLI (needed for config_source = ssm, SSM deploys and ECR images)."
  type        = bool
  default     = false
}

variable "enable_ssm_agent" {
  description = "Enable the SSM agent that Canonical's AWS images ship (AWS only)."
  type        = bool
  default     = false
}

variable "deploy_ssh_public_key" {
  description = "Public key of the CI deploy key (DEPLOY_MODE=ssh). Creates the weir-deploy user whose only command is the deploy. Empty disables SSH deploys."
  type        = string
  default     = ""

  validation {
    condition     = var.deploy_ssh_public_key == "" || can(regex("^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/=]+( [^\n]*)?$", var.deploy_ssh_public_key))
    error_message = "deploy_ssh_public_key must be a single OpenSSH public key line."
  }
}

variable "metadata_from_egress" {
  description = "Let the compose `egress` network reach the instance metadata service (169.254.169.254). True on AWS, where WAL-G uses the instance role through IMDSv2; every other container network is always refused it (files/weir-metadata-guard)."
  type        = bool
  default     = false
}
