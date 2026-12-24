# Values the release workflow and the host's compose-env parameter need (see README.md).

output "instance_id" {
  description = "EC2 instance ID: GitHub environment variable DEPLOY_INSTANCE_ID; SSM session target."
  value       = aws_instance.app.id
}

output "public_ip" {
  description = "Elastic IP of the host: GitHub environment variable DEPLOY_SSH_HOST when DEPLOY_MODE=ssh."
  value       = aws_eip.app.public_ip
}

output "stack_domain" {
  description = "WEIR_DOMAIN for compose-env; GitHub environment variable WEIR_DOMAIN."
  value       = local.stack_domain
}

output "health_urls" {
  description = "Health endpoints the release workflow checks after a deploy."
  value = {
    app = "https://app.${local.stack_domain}/health"
    api = "https://api.${local.stack_domain}/health"
  }
}

output "backup_bucket" {
  description = "Backup bucket name: GitHub environment variable RELEASE_BUCKET."
  value       = aws_s3_bucket.backups.id
}

output "walg_s3_prefix" {
  description = "WALG_S3_PREFIX for compose-env."
  value       = "s3://${aws_s3_bucket.backups.id}/walg"
}

output "storage_kms_key_arn" {
  description = "WALG_S3_SSE_KMS_ID for compose-env; key for the SecureString parameters."
  value       = aws_kms_key.storage.arn
}

output "tenant_kek_arn" {
  description = "KMS key that wraps per-organisation data keys (SEC-03)."
  value       = aws_kms_key.tenant_kek.arn
}

output "github_deploy_role_arn" {
  description = "GitHub environment variable AWS_DEPLOY_ROLE_ARN."
  value       = aws_iam_role.github_deploy.arn
}

output "deploy_document_name" {
  description = "GitHub environment variable DEPLOY_DOCUMENT."
  value       = aws_ssm_document.deploy.name
}

output "ssm_parameter_prefix" {
  description = "Where deploy.sh reads compose-env, app-env and registry-pull."
  value       = local.ssm_prefix
}

output "compose_env" {
  description = "AWS-specific lines for compose-env (infra/compose/production.env.example)."
  value = {
    AWS_REGION         = var.aws_region
    WEIR_DOMAIN     = local.stack_domain
    WALG_S3_PREFIX     = "s3://${aws_s3_bucket.backups.id}/walg"
    WALG_S3_SSE        = "aws:kms"
    WALG_S3_SSE_KMS_ID = aws_kms_key.storage.arn
  }
}

output "kek_settings" {
  description = "Application settings for the tenant KEK (app-env, SEC-03; read from T3.3)."
  value = {
    WEIR_KEK_PROVIDER   = "aws-kms"
    WEIR_KEK_AWS_KEY_ID = aws_kms_key.tenant_kek.arn
  }
}

output "dns_records" {
  description = "Records the stack needs (created in Route 53 when manage_dns is true; add them at your DNS provider otherwise)."
  value = concat(
    [for host in local.dns_hosts : {
      name  = "${host}.${local.stack_domain}"
      type  = "A"
      ttl   = 300
      value = aws_eip.app.public_ip
    }],
    var.acme_ca_domain != "" ? [{
      name  = local.stack_domain
      type  = "CAA"
      ttl   = 3600
      value = "0 issue \"${var.acme_ca_domain}\""
    }] : [],
  )
}

output "dns_managed" {
  description = "Whether Terraform created the records in Route 53."
  value       = var.manage_dns
}
