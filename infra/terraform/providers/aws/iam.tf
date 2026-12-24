# Instance role for the Weir host (BUILD_PLAN §3.7): S3 backup bucket, KMS, SSM, ECR pull.
# Containers on the `egress` network reach these credentials through IMDSv2 (docs/adr/0001-egress.md).

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "app" {
  name               = "${local.name}-app"
  description        = "Weir host: backups, KMS, SSM parameters, image pulls"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
}

# SSM agent: Session Manager (no SSH) and Run Command (deploys).
resource "aws_iam_role_policy_attachment" "app_ssm_core" {
  role       = aws_iam_role.app.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "app" {
  statement {
    sid       = "BackupBucketList"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [aws_s3_bucket.backups.arn]
  }

  # WAL-G: wal-push, backup-push, backup-fetch, wal-fetch and delete (retention).
  statement {
    sid       = "WalgObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${aws_s3_bucket.backups.arn}/walg/*"]
  }

  statement {
    sid       = "ReleaseBundlesRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.backups.arn}/releases/*"]
  }

  # SSE-KMS on the bucket, SecureString parameters.
  statement {
    sid       = "StorageKey"
    actions   = ["kms:Decrypt", "kms:GenerateDataKey", "kms:DescribeKey"]
    resources = [aws_kms_key.storage.arn]
  }

  # SEC-03: wrap and unwrap per-organisation data keys.
  statement {
    sid = "TenantKek"
    actions = [
      "kms:Encrypt",
      "kms:Decrypt",
      "kms:ReEncryptFrom",
      "kms:ReEncryptTo",
      "kms:GenerateDataKey",
      "kms:GenerateDataKeyWithoutPlaintext",
      "kms:DescribeKey",
    ]
    resources = [aws_kms_key.tenant_kek.arn]
  }

  # deploy.sh reads compose-env, app-env and registry-pull.
  statement {
    sid       = "WeirParameters"
    actions   = ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"]
    resources = ["arn:${local.partition}:ssm:${var.aws_region}:${local.account_id}:parameter${local.ssm_prefix}/*"]
  }

  # Images come from GHCR by default (any OCI registry works, ADR 0002); ECR pull is allowed for
  # weir-* repositories so IMAGE_PREFIX can point at ECR.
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
    resources = ["arn:${local.partition}:ecr:${var.aws_region}:${local.account_id}:repository/weir-*"]
  }
}

resource "aws_iam_role_policy" "app" {
  name   = "weir-host"
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.app.json
}

resource "aws_iam_instance_profile" "app" {
  name = "${local.name}-app"
  role = aws_iam_role.app.name
}

# Data Lifecycle Manager service role for the daily data volume snapshots.
data "aws_iam_policy_document" "dlm_assume" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["dlm.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "dlm" {
  name               = "${local.name}-dlm"
  description        = "Data Lifecycle Manager: daily snapshots of the Weir data volume"
  assume_role_policy = data.aws_iam_policy_document.dlm_assume.json
}

resource "aws_iam_role_policy_attachment" "dlm" {
  role       = aws_iam_role.dlm.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}
