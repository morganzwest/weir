# Monthly restore drill on a fresh instance (NFR-05, T8.5, D-174). Off by default
# (restore_drill_enabled = false); written, never applied by automation. See docs/runbooks/restore.md.
#
# EventBridge Scheduler starts a new EC2 instance from the launch template below on the first Sunday
# of every month. The instance installs Docker, restores the latest WAL-G base backup plus WAL from the
# backup bucket (infra/scripts/restore-drill.sh), runs the smoke checks, uploads its result to
# s3://<backup bucket>/drill-results/<environment>/ and powers off; shutdown terminates it. Nothing
# runs between drills, so the drill costs only the hours it runs.
#
# The drill role can read walg/ and write drill-results/ only: it cannot change or delete a backup.
# Variables live here (not in variables.tf) so this task stays one file.

variable "restore_drill_enabled" {
  description = "Create the restore drill launch template, role and monthly schedule (T8.5)."
  type        = bool
  default     = false
}

variable "restore_drill_postgres_image" {
  description = "weir-postgres image the drill restores with, the same image and tag the host runs (IMAGE_PREFIX/weir-postgres:POSTGRES_TAG). Required when restore_drill_enabled."
  type        = string
  default     = ""
}

variable "restore_drill_instance_type" {
  description = "Instance type of the drill instance. The restored server needs no more than the host's Postgres (6 GB limit)."
  type        = string
  default     = "m7i.large"
}

variable "restore_drill_volume_size_gb" {
  description = "Root volume of the drill instance in GB. 0 means data_volume_size_gb + 40 (the restored data plus OS and image)."
  type        = number
  default     = 0
}

variable "restore_drill_schedule" {
  description = "EventBridge Scheduler expression (UTC). Default: the first Sunday of each month at 04:30, after the 02:15 base backup and the 03:30 snapshot."
  type        = string
  default     = "cron(30 4 ? * SUN#1 *)"
}

variable "restore_drill_schedule_enabled" {
  description = "Run the drill on the schedule. False keeps the launch template for drills started by hand only."
  type        = bool
  default     = true
}

variable "restore_drill_rto_target_seconds" {
  description = "RTO target the drill is measured against (NFR-05: 2 h)."
  type        = number
  default     = 7200
}

locals {
  restore_drill_count = var.restore_drill_enabled ? 1 : 0
  restore_drill_ecr   = can(regex("^[0-9]{12}\\.dkr\\.ecr\\.", var.restore_drill_postgres_image))
  restore_drill_disk  = var.restore_drill_volume_size_gb > 0 ? var.restore_drill_volume_size_gb : var.data_volume_size_gb + 40
}

module "restore_drill" {
  source = "../../modules/restore-drill"
  count  = local.restore_drill_count

  environment    = var.environment
  postgres_image = var.restore_drill_postgres_image
  registry_login = local.restore_drill_ecr ? "ecr" : "none"
  aws_region     = var.aws_region
  walg_env = {
    AWS_REGION     = var.aws_region
    WALG_S3_PREFIX = "s3://${aws_s3_bucket.backups.bucket}/walg"
  }
  result_s3_uri      = "s3://${aws_s3_bucket.backups.bucket}/drill-results/"
  rto_target_seconds = var.restore_drill_rto_target_seconds
}

# --- Drill instance identity: read backups, write its own result -----------------------------------

resource "aws_iam_role" "restore_drill" {
  count = local.restore_drill_count

  name               = "${local.name}-restore-drill"
  description        = "Weir restore drill instance: read WAL-G backups, write drill results"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

data "aws_iam_policy_document" "restore_drill" {
  statement {
    sid       = "BackupBucketList"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.backups.arn]
  }

  statement {
    sid       = "ReadBackups"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.backups.arn}/walg/*"]
  }

  statement {
    sid       = "WriteDrillResults"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.backups.arn}/drill-results/*"]
  }

  statement {
    sid       = "StorageKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.storage.arn]
  }

  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid = "EcrPull"
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:GetDownloadUrlForLayer",
    ]
    resources = ["arn:${local.partition}:ecr:${var.aws_region}:${local.account_id}:repository/weir-postgres"]
  }
}

resource "aws_iam_role_policy" "restore_drill" {
  count = local.restore_drill_count

  name   = "restore-drill"
  role   = aws_iam_role.restore_drill[0].id
  policy = data.aws_iam_policy_document.restore_drill.json
}

resource "aws_iam_instance_profile" "restore_drill" {
  count = local.restore_drill_count

  name = "${local.name}-restore-drill"
  role = aws_iam_role.restore_drill[0].name
}

# No inbound at all; outbound HTTPS (S3 through the gateway endpoint, ECR, Docker's apt repository)
# and HTTP (Ubuntu mirrors).
resource "aws_security_group" "restore_drill" {
  count = local.restore_drill_count

  name        = "${local.name}-restore-drill"
  description = "Weir restore drill: no inbound, web out"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "${local.name}-restore-drill" }
}

resource "aws_vpc_security_group_egress_rule" "restore_drill" {
  for_each = var.restore_drill_enabled ? toset(["80", "443"]) : toset([])

  security_group_id = aws_security_group.restore_drill[0].id
  description       = "Outbound TCP ${each.value}"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.value)
  to_port           = tonumber(each.value)
  cidr_ipv4         = "0.0.0.0/0"
}

resource "aws_launch_template" "restore_drill" {
  count = local.restore_drill_count

  name                                 = "${local.name}-restore-drill"
  description                          = "Weir restore drill (T8.5): restores the latest backup, records RTO, terminates"
  image_id                             = data.aws_ssm_parameter.ubuntu_ami.value
  instance_type                        = var.restore_drill_instance_type
  instance_initiated_shutdown_behavior = "terminate"
  ebs_optimized                        = true
  user_data                            = module.restore_drill[0].cloud_init_gzip_base64

  iam_instance_profile {
    arn = aws_iam_instance_profile.restore_drill[0].arn
  }

  network_interfaces {
    subnet_id                   = aws_subnet.public.id
    security_groups             = [aws_security_group.restore_drill[0].id]
    associate_public_ip_address = true
    delete_on_termination       = true
  }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
    # 2: WAL-G in the drill containers uses the instance role through IMDSv2.
    http_put_response_hop_limit = 2
    instance_metadata_tags      = "disabled"
  }

  block_device_mappings {
    device_name = "/dev/sda1"

    ebs {
      volume_type           = "gp3"
      volume_size           = local.restore_drill_disk
      encrypted             = true
      kms_key_id            = aws_kms_key.storage.arn
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "${local.name}-restore-drill", "weir:role" = "restore-drill" }
  }

  tag_specifications {
    resource_type = "volume"
    tags          = { Name = "${local.name}-restore-drill", "weir:role" = "restore-drill" }
  }

  lifecycle {
    precondition {
      condition     = var.restore_drill_postgres_image != ""
      error_message = "restore_drill_postgres_image is required when restore_drill_enabled is true."
    }
  }
}

# --- Monthly schedule ------------------------------------------------------------------------------

data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "restore_drill_scheduler" {
  count = local.restore_drill_count

  name               = "${local.name}-restore-drill-scheduler"
  description        = "EventBridge Scheduler: launch the monthly restore drill instance"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

data "aws_iam_policy_document" "restore_drill_scheduler" {
  count = local.restore_drill_count

  # Only instances from the drill launch template.
  statement {
    sid       = "RunDrillInstance"
    actions   = ["ec2:RunInstances"]
    resources = ["*"]

    condition {
      test     = "ArnEquals"
      variable = "ec2:LaunchTemplate"
      values   = [aws_launch_template.restore_drill[0].arn]
    }
  }

  statement {
    sid       = "TagOnLaunch"
    actions   = ["ec2:CreateTags"]
    resources = ["*"]

    condition {
      test     = "StringEquals"
      variable = "ec2:CreateAction"
      values   = ["RunInstances"]
    }
  }

  statement {
    sid       = "PassDrillRole"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.restore_drill[0].arn]
  }

  # The encrypted root volume is created with the caller's access to the storage key.
  statement {
    sid       = "EncryptedVolume"
    actions   = ["kms:CreateGrant", "kms:GenerateDataKeyWithoutPlaintext", "kms:Decrypt", "kms:DescribeKey"]
    resources = [aws_kms_key.storage.arn]

    condition {
      test     = "StringEquals"
      variable = "kms:ViaService"
      values   = ["ec2.${var.aws_region}.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy" "restore_drill_scheduler" {
  count = local.restore_drill_count

  name   = "launch-restore-drill"
  role   = aws_iam_role.restore_drill_scheduler[0].id
  policy = data.aws_iam_policy_document.restore_drill_scheduler[0].json
}

resource "aws_scheduler_schedule" "restore_drill" {
  count = local.restore_drill_count

  name                         = "${local.name}-restore-drill"
  description                  = "Monthly Weir restore drill (NFR-05, T8.5)"
  schedule_expression          = var.restore_drill_schedule
  schedule_expression_timezone = "UTC"
  state                        = var.restore_drill_schedule_enabled ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = "arn:${local.partition}:scheduler:::aws-sdk:ec2:runInstances"
    role_arn = aws_iam_role.restore_drill_scheduler[0].arn
    input = jsonencode({
      MinCount = 1
      MaxCount = 1
      LaunchTemplate = {
        LaunchTemplateId = aws_launch_template.restore_drill[0].id
        Version          = "$Latest"
      }
    })

    retry_policy {
      maximum_retry_attempts       = 2
      maximum_event_age_in_seconds = 3600
    }
  }
}

output "restore_drill_launch_template_id" {
  description = "Launch template of the restore drill; start a drill by hand with aws ec2 run-instances --launch-template LaunchTemplateId=<id>."
  value       = var.restore_drill_enabled ? aws_launch_template.restore_drill[0].id : null
}
