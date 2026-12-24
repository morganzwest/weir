# Two customer-managed keys with yearly rotation. The default key policy delegates access to IAM in
# this account; iam.tf grants each role only the operations it needs.

# storage: EBS volumes (root, data and their snapshots), the backup bucket (WAL-G, release bundles)
# and the SecureString parameters under /weir/<environment>/.
resource "aws_kms_key" "storage" {
  description             = "${local.name}: EBS, backup bucket and SSM parameters"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  tags = { Name = "${local.name}-storage" }
}

resource "aws_kms_alias" "storage" {
  name          = "alias/${local.name}-storage"
  target_key_id = aws_kms_key.storage.key_id
}

# tenant-kek: wraps the per-organisation data keys for secrets at rest (SEC-03). Used by the apps
# through the instance role; never used to encrypt data directly.
resource "aws_kms_key" "tenant_kek" {
  description             = "${local.name}: key-encryption key for per-organisation data keys (SEC-03)"
  enable_key_rotation     = true
  deletion_window_in_days = 30

  tags = { Name = "${local.name}-tenant-kek" }
}

resource "aws_kms_alias" "tenant_kek" {
  name          = "alias/${local.name}-tenant-kek"
  target_key_id = aws_kms_key.tenant_kek.key_id
}
