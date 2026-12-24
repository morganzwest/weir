# Renders the cloud-init document for a Weir host. The scripts in files/ do the work and also run
# by hand on a machine that has no cloud-init (see README.md).
#
# Everything that runs as root on the host is delivered here, never in a release bundle (ADR 0002
# section 6): the deploy entry points, weir-deploy itself (infra/scripts/deploy.sh), the metadata
# guard and the WAL-G backup units (infra/systemd/).

locals {
  repo_infra = "${path.module}/../../.."

  bootstrap_env = join("\n", [
    "WEIR_ENV=${var.environment}",
    "DATA_DEVICE=${var.data_device}",
    "DATA_MOUNT=${var.data_mount}",
    "WEIR_CONFIG_SOURCE=${var.config_source}",
    "INSTALL_AWS_CLI=${var.install_aws_cli}",
    "ENABLE_SSM_AGENT=${var.enable_ssm_agent}",
    "METADATA_FROM_EGRESS=${var.metadata_from_egress}",
    "",
  ])

  # Written to /usr/local/lib/weir/<name>; bootstrap.sh installs them from there.
  host_files = {
    "bootstrap.sh"                = { mode = "0755", content = file("${path.module}/files/bootstrap.sh") }
    "weir-deploy-bundle"       = { mode = "0755", content = file("${path.module}/files/weir-deploy-bundle") }
    "weir-deploy-ssh"          = { mode = "0755", content = file("${path.module}/files/weir-deploy-ssh") }
    "weir-metadata-guard"      = { mode = "0755", content = file("${path.module}/files/weir-metadata-guard") }
    "deploy.sh"                   = { mode = "0755", content = file("${local.repo_infra}/scripts/deploy.sh") }
    "weir-walg-backup.service" = { mode = "0644", content = file("${local.repo_infra}/systemd/weir-walg-backup.service") }
    "weir-walg-backup.timer"   = { mode = "0644", content = file("${local.repo_infra}/systemd/weir-walg-backup.timer") }
  }

  cloud_init = templatefile("${path.module}/templates/cloud-init.yaml.tftpl", {
    bootstrap_env = local.bootstrap_env
    deploy_key    = var.deploy_ssh_public_key == "" ? "" : "${var.deploy_ssh_public_key}\n"
    host_files = [
      for name in sort(keys(local.host_files)) : {
        path        = "/usr/local/lib/weir/${name}"
        permissions = local.host_files[name].mode
        content     = local.host_files[name].content
      }
    ]
  })

  # cloud-init detects gzip user data. One gzip over the whole document compresses far better than
  # per-file gz+b64, and keeps the scripts inside AWS's 16 KiB user data limit.
  cloud_init_gzip_base64 = base64gzip(local.cloud_init)
}
