# AWS reference stack for a Weir host: BUILD_PLAN §3.7, task T0.6, ADR 0002.
# Written only; never applied by automation. See README.md for the manual apply steps.
# Works with Terraform >= 1.10 and OpenTofu >= 1.10 (S3 backend with use_lockfile).

terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }

  # Remote state with locking. Partial configuration: pass the bucket and key at init time,
  #   terraform init -backend-config=backend.hcl   (template: backend.hcl.example)
  backend "s3" {}
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      "weir:environment" = var.environment
      "weir:managed-by"  = "terraform"
      "weir:repo-path"   = "infra/terraform/providers/aws"
    }
  }
}

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

locals {
  name         = "weir-${var.environment}"
  account_id   = data.aws_caller_identity.current.account_id
  partition    = data.aws_partition.current.partition
  stack_domain = var.stack_domain != "" ? var.stack_domain : "${var.environment}.${var.hosted_zone_name}"
  ssm_prefix   = "/weir/${var.environment}"
}
