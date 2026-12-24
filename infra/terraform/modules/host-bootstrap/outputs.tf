output "cloud_init" {
  description = "cloud-init document (#cloud-config), uncompressed. For providers whose user data limit it fits (Hetzner: 32 KiB)."
  value       = local.cloud_init
}

output "cloud_init_gzip_base64" {
  description = "The same document gzipped and base64-encoded, for user_data_base64 (AWS: 16 KiB limit on the decoded bytes)."
  value       = local.cloud_init_gzip_base64

  precondition {
    # 16384 decoded bytes = 21848 base64 characters.
    condition     = length(local.cloud_init_gzip_base64) <= 21848
    error_message = "The gzipped cloud-init document exceeds 16 KiB; trim the scripts in files/ or deliver them another way."
  }
}
