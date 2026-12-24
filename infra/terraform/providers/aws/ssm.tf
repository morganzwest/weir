# SSM: Session Manager replaces SSH for administration (instance role has
# AmazonSSMManagedInstanceCore; port 22 is closed unless ssh_ingress_cidrs is set) and Run Command
# deploys releases through the document below (DEPLOY_MODE=ssm, the AWS adapter of ADR 0002).
#
# Secrets are NOT managed here, so their values never enter Terraform state. Create them once with
# the AWS CLI (SecureString, storage key), see README.md:
#   /weir/<environment>/compose-env   /opt/weir/.env  (infra/compose/production.env.example)
#   /weir/<environment>/app-env       /opt/weir/app.env (optional)
#   /weir/<environment>/registry-pull "<user>:<token>" for the image registry, or "none"
#                                        (the older name ghcr-pull is still read)

# The only command the GitHub deploy role may run on the host: fetch the release bundle uploaded
# by release.yml and hand it, as data, to the host's own weir-deploy-bundle (installed root-owned
# by modules/host-bootstrap, same entry point as SSH deploys). Nothing in the bundle is executed: the
# role can choose a release, not run commands (ADR 0002 section 6). The tag pattern rules out shell
# injection.
resource "aws_ssm_document" "deploy" {
  name            = "${local.name}-deploy"
  document_type   = "Command"
  document_format = "YAML"
  target_type     = "/AWS::EC2::Instance"

  content = yamlencode({
    schemaVersion = "2.2"
    description   = "Deploy a Weir release (${var.environment}) with the host's weir-deploy"
    parameters = {
      tag = {
        type           = "String"
        description    = "Image tag and release bundle name (git commit SHA)."
        allowedPattern = "^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$"
      }
    }
    mainSteps = [
      {
        action = "aws:runShellScript"
        name   = "deploy"
        inputs = {
          timeoutSeconds = "1800"
          runCommand = [
            "set -eu",
            "install -d -m 0750 /opt/weir/releases",
            "bundle=$(mktemp /opt/weir/releases/.ssm-bundle.XXXXXX)",
            "trap 'rm -f \"$bundle\"' EXIT",
            "aws s3 cp --only-show-errors --region ${var.aws_region} s3://${aws_s3_bucket.backups.id}/releases/{{ tag }}.tar.gz \"$bundle\"",
            "WEIR_ENV=${var.environment} WEIR_CONFIG_SOURCE=ssm AWS_REGION=${var.aws_region} /usr/local/sbin/weir-deploy-bundle '{{ tag }}' <\"$bundle\"",
          ]
        }
      }
    ]
  })
}
