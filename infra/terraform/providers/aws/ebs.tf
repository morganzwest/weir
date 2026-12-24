# Postgres data volume (D5, BUILD_PLAN §3.7): 200 GB gp3, 3000 IOPS, mounted at /mnt/pgdata,
# daily snapshots by Data Lifecycle Manager. Snapshots are crash-consistent; WAL-G (NFR-05) is the
# primary backup and the only point-in-time recovery path.

resource "aws_ebs_volume" "pgdata" {
  availability_zone = var.availability_zone
  type              = "gp3"
  size              = var.data_volume_size_gb
  iops              = var.data_volume_iops
  throughput        = var.data_volume_throughput
  encrypted         = true
  kms_key_id        = aws_kms_key.storage.arn

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Name               = "${local.name}-pgdata"
    "weir:snapshot" = "${local.name}-pgdata"
  }
}

resource "aws_volume_attachment" "pgdata" {
  # Shows up as an NVMe device on Nitro instances; user data finds it by volume ID instead.
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.pgdata.id
  instance_id                    = aws_instance.app.id
  stop_instance_before_detaching = true
}

resource "aws_dlm_lifecycle_policy" "pgdata" {
  description        = "${local.name}: daily snapshots of the Postgres data volume"
  execution_role_arn = aws_iam_role.dlm.arn
  state              = "ENABLED"

  policy_details {
    resource_types = ["VOLUME"]

    target_tags = {
      "weir:snapshot" = "${local.name}-pgdata"
    }

    schedule {
      name      = "daily"
      copy_tags = true

      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = [var.snapshot_time_utc]
      }

      retain_rule {
        count = var.snapshot_retention_count
      }

      tags_to_add = {
        "weir:snapshot-policy" = "daily"
      }
    }
  }

  tags = { Name = "${local.name}-pgdata-snapshots" }
}
