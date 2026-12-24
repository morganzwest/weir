# Renders the cloud-init document for a restore drill instance: install Docker (and the AWS CLI where
# needed), run infra/scripts/restore-drill.sh against the backup storage, upload the result, power
# off. The same scripts run by hand on any Linux host (see README.md).

locals {
  repo_infra = "${path.module}/../../.."

  drill_env = join("\n", concat(
    [
      "WEIR_ENV=${var.environment}",
      "DRILL_IMAGE=${var.postgres_image}",
      "DRILL_REGISTRY_LOGIN=${var.registry_login}",
      "DRILL_AWS_REGION=${var.aws_region}",
      "DRILL_RESULT_S3_URI=${var.result_s3_uri}",
      "DRILL_RTO_TARGET_SECONDS=${var.rto_target_seconds}",
      "DRILL_POWER_OFF=${var.power_off_when_done}",
      "DRILL_RESULTS_DIR=/var/lib/weir/restore-drill",
    ],
    [for k in sort(keys(var.walg_env)) : "${k}=${var.walg_env[k]}"],
    [""],
  ))

  cloud_init = templatefile("${path.module}/templates/cloud-init.yaml.tftpl", {
    drill_env           = local.drill_env
    max_runtime_minutes = var.max_runtime_minutes
    files = [
      { path = "/usr/local/lib/weir/restore-drill.sh", content = file("${local.repo_infra}/scripts/restore-drill.sh") },
      { path = "/usr/local/lib/weir/run-restore-drill.sh", content = file("${path.module}/files/run-restore-drill.sh") },
    ]
  })

  cloud_init_gzip_base64 = base64gzip(local.cloud_init)
}
