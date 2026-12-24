variable "environment" {
  description = "Environment whose backups the drill restores (used in log lines and the result file name)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,19}$", var.environment))
    error_message = "environment must be 2-20 lower-case letters, digits or '-', starting with a letter."
  }
}

variable "postgres_image" {
  description = "The weir-postgres image (with WAL-G) the production host runs, e.g. <account>.dkr.ecr.<region>.amazonaws.com/weir-postgres:16. Pin the same tag as POSTGRES_TAG."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9._/:@-]+$", var.postgres_image))
    error_message = "postgres_image must be an image reference."
  }
}

variable "registry_login" {
  description = "How the drill instance logs in to the image registry: none (public or pre-authorised registry) or ecr (instance role)."
  type        = string
  default     = "none"

  validation {
    condition     = contains(["none", "ecr"], var.registry_login)
    error_message = "registry_login must be none or ecr."
  }
}

variable "walg_env" {
  description = "Non-secret WAL-G and storage settings for the drill (WALG_S3_PREFIX, AWS_REGION, AWS_ENDPOINT, AWS_S3_FORCE_PATH_STYLE). Secrets (static keys, WALG_LIBSODIUM_KEY) must come from the instance identity or a secret store, never from here: user data is readable by anyone who can describe the instance."
  type        = map(string)

  validation {
    condition     = contains(keys(var.walg_env), "WALG_S3_PREFIX")
    error_message = "walg_env must contain WALG_S3_PREFIX."
  }

  validation {
    condition     = alltrue([for k in keys(var.walg_env) : can(regex("^(WALG|AWS)_[A-Z0-9_]+$", k)) && !contains(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "WALG_LIBSODIUM_KEY"], k)])
    error_message = "walg_env keys must be WALG_* or AWS_* settings and must not be secrets."
  }
}

variable "aws_region" {
  description = "Region for the AWS CLI (ECR login and the result upload). Empty when neither is used."
  type        = string
  default     = ""
}

variable "result_s3_uri" {
  description = "Where the drill uploads its result JSON (s3://bucket/drill-results/). Empty keeps the result on the instance and in its console output only."
  type        = string
  default     = ""

  validation {
    condition     = var.result_s3_uri == "" || can(regex("^s3://[a-z0-9.-]+/([A-Za-z0-9._/-]+/)?$", var.result_s3_uri))
    error_message = "result_s3_uri must be empty or s3://bucket/prefix/ ending in a slash."
  }
}

variable "rto_target_seconds" {
  description = "RTO target the drill is measured against (NFR-05: 2 h)."
  type        = number
  default     = 7200
}

variable "max_runtime_minutes" {
  description = "The instance powers itself off after this long whatever happens, so a stuck drill cannot run up a bill."
  type        = number
  default     = 240

  validation {
    condition     = var.max_runtime_minutes >= 30 && var.max_runtime_minutes <= 1440
    error_message = "max_runtime_minutes must be between 30 and 1440."
  }
}

variable "power_off_when_done" {
  description = "Power off when the drill finishes (with a terminate-on-shutdown launch setting the instance then disappears). Set false to keep it for inspection."
  type        = bool
  default     = true
}
