# The single Weir host (D4, BUILD_PLAN §3.7): Ubuntu 24.04, Docker Engine + compose plugin.
# Bootstrap is the provider-neutral modules/host-bootstrap (cloud-init, ADR 0002): Docker, the AWS CLI
# and SSM agent, the data volume at /mnt/pgdata and the deploy entry point. Releases are deployed
# later through SSM (ssm.tf) or, if deploy_ssh_public_key is set, over SSH (infra/scripts/deploy.sh).

module "host_bootstrap" {
  source = "../../modules/host-bootstrap"

  environment = var.environment
  # Nitro exposes EBS as NVMe; the device serial is the volume ID without the dash.
  data_device           = "/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${replace(aws_ebs_volume.pgdata.id, "-", "")}"
  config_source         = "ssm"
  install_aws_cli       = true
  enable_ssm_agent      = true
  deploy_ssh_public_key = var.deploy_ssh_public_key
  # WAL-G (archive_command, walg job) uses the instance role through IMDSv2 from the egress network.
  metadata_from_egress = true
}

# Canonical's published AMI ID for Ubuntu 24.04 LTS (amd64, gp3 root).
data "aws_ssm_parameter" "ubuntu_ami" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "aws_instance" "app" {
  ami                    = data.aws_ssm_parameter.ubuntu_ami.value
  instance_type          = var.instance_type
  availability_zone      = var.availability_zone
  subnet_id              = aws_subnet.public.id
  vpc_security_group_ids = [aws_security_group.app.id]
  iam_instance_profile   = aws_iam_instance_profile.app.name
  ebs_optimized          = true

  disable_api_termination = var.termination_protection

  # Gzipped: the scripts would not fit the 16 KiB user data limit as plain text.
  user_data_base64 = module.host_bootstrap.cloud_init_gzip_base64

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
    # 2 lets containers on Docker bridge networks reach IMDSv2 (instance role for WAL-G and KMS).
    # The host firewall (weir-metadata-guard) refuses it to every container network except
    # egress; containers on internal networks (sandbox) have no route to it at all (ADR 0001).
    http_put_response_hop_limit = 2
    instance_metadata_tags      = "disabled"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_size_gb
    encrypted             = true
    kms_key_id            = aws_kms_key.storage.arn
    delete_on_termination = true

    tags = { Name = "${local.name}-root" }
  }

  # A new AMI or bootstrap script must not replace a running host; rebuild deliberately instead.
  lifecycle {
    ignore_changes = [ami, user_data, user_data_base64]
  }

  tags = { Name = "${local.name}-app" }
}

resource "aws_eip" "app" {
  domain   = "vpc"
  instance = aws_instance.app.id

  tags = { Name = "${local.name}-app" }

  depends_on = [aws_internet_gateway.main]
}
