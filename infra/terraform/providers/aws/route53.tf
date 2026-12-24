# DNS for the four Caddy hosts (SPEC §7.1) under the stack domain, e.g. app.staging.weirlabs.ai.
# With manage_dns = false nothing here is created: the dns_records output lists the records to add
# at whichever DNS provider holds the zone (D-182, docs/runbooks/cut-over.md).

locals {
  dns_hosts = ["app", "api", "hooks", "mcp"]
}

data "aws_route53_zone" "main" {
  count = var.manage_dns ? 1 : 0

  name         = var.hosted_zone_name
  private_zone = false
}

resource "aws_route53_record" "hosts" {
  for_each = var.manage_dns ? toset(local.dns_hosts) : toset([])

  zone_id = data.aws_route53_zone.main[0].zone_id
  name    = "${each.key}.${local.stack_domain}"
  type    = "A"
  ttl     = 300
  records = [aws_eip.app.public_ip]
}

# Only the configured CA (Let's Encrypt, used by Caddy) may issue certificates for these names.
resource "aws_route53_record" "caa" {
  count = var.manage_dns && var.acme_ca_domain != "" ? 1 : 0

  zone_id = data.aws_route53_zone.main[0].zone_id
  name    = local.stack_domain
  type    = "CAA"
  ttl     = 3600
  records = ["0 issue \"${var.acme_ca_domain}\""]
}
