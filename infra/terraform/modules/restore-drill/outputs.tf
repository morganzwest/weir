output "cloud_init" {
  description = "cloud-init document (#cloud-config), uncompressed."
  value       = local.cloud_init
}

output "cloud_init_gzip_base64" {
  description = "The same document gzipped and base64-encoded, for user_data_base64 (AWS: 16 KiB limit on the decoded bytes)."
  value       = local.cloud_init_gzip_base64

  precondition {
    condition     = length(local.cloud_init_gzip_base64) <= 21848
    error_message = "The gzipped cloud-init document exceeds 16 KiB."
  }
}
