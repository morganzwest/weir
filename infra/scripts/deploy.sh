#!/usr/bin/env bash
# Deploys one Weir release to this host (BUILD_PLAN T0.6): docker compose pull && up -d.
#
# Provider neutral (ADR 0002). Installed root-owned as /usr/local/sbin/weir-deploy by
# infra/terraform/modules/host-bootstrap; it is never taken from a release bundle (D-74). The
# bundle is data: weir-deploy-bundle extracts it (regular files only) to
# /opt/weir/releases/<tag> and runs
#   weir-deploy <image tag> /opt/weir/releases/<tag>
# This script reads only these files from it, and checks the compose file against a policy before
# Docker sees it (check_compose_policy), so the deploy identity (CI's SSH key or SSM role) cannot
# turn a bundle into root on the host:
#   infra/compose/{docker-compose.yml,Caddyfile,otel-collector.yaml,otel-collector.otlp.yaml}
#   infra/compose/walg/backup.sh
# Started by your own deploy pipeline in one of two ways (DEPLOY_MODE, see infra/README.md):
#   ssh  the bundle is streamed over SSH to weir-deploy-bundle (forced command + one sudo rule)
#   ssm  (AWS) the Terraform-managed SSM document fetches the bundle from S3 into the same entry point
#
# Usage:  WEIR_ENV=staging [WEIR_CONFIG_SOURCE=file|ssm] [AWS_REGION=...] \
#           weir-deploy <image tag> <release dir>
#
# Steps: snapshot the installed files, read env files from the config source, install and
# policy-check the compose file, log in to the registry, pull images, validate the Caddyfile, install
# the other config files, run migrations, `up -d --wait`, reload Caddy if its config changed, record
# the tag in RELEASE. If any step fails after the snapshot, every installed file is restored and,
# when containers were touched, the previous release (RELEASE) is started again; the script fails.
# Migrations are not rolled back: they must stay backward compatible with the previous release.
#
# Config source (WEIR_CONFIG_SOURCE, default file; /etc/weir/deploy.env sets it per host):
#   file   files in /opt/weir/config/ (root-owned, 0600), written by the operator or a secret
#          manager; any provider
#   ssm    SecureString parameters under /weir/<env>/ in AWS SSM Parameter Store
#          (infra/terraform/providers/aws/ssm.tf)
# Entries, same names in both:
#   compose-env    contents of /opt/weir/.env (template: infra/compose/production.env.example)
#   app-env        contents of /opt/weir/app.env (optional application settings)
#   registry-pull  "<user>:<token>" for the image registry, or "none"/absent when images are public
#                  or the registry is ECR (instance role). The older SSM name ghcr-pull is still read.

set -Eeuo pipefail
umask 077

readonly TAG="${1:-}"
readonly RELEASE_ARG="${2:-}"
readonly WEIR_ENV="${WEIR_ENV:-staging}"
readonly WEIR_DIR="${WEIR_DIR:-/opt/weir}"
readonly WAIT_TIMEOUT_S="${DEPLOY_WAIT_TIMEOUT_S:-300}"
readonly CONFIG_SOURCE="${WEIR_CONFIG_SOURCE:-file}"
readonly CONFIG_DIR="${WEIR_DIR}/config"
readonly SNAPSHOT_DIR="${WEIR_DIR}/.deploy-previous"
readonly SSM_PREFIX="/weir/${WEIR_ENV}"
readonly TAG_PATTERN='^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
readonly LOCK_FILE="${DEPLOY_LOCK_FILE:-/var/lock/weir-deploy.lock}"

# Files this script installs into WEIR_DIR, relative to it. Snapshotted before a deploy and
# restored if it fails. Config files sit in directories that are bind-mounted as a whole, so an
# atomic rename inside them is visible to the running container.
readonly MANAGED_FILES=(
  .env
  app.env
  docker-compose.yml
  caddy/Caddyfile
  otel/otel-collector.yaml
  otel/otel-collector.otlp.yaml
  walg/backup.sh
)

log() { printf '%s deploy[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${WEIR_ENV}" "$*"; }
die() {
  log "ERROR: $*" >&2
  exit 1
}

[[ "${EUID}" -eq 0 ]] || die "must run as root"
[[ "${TAG}" =~ ${TAG_PATTERN} ]] || die "usage: weir-deploy <image tag> <release dir>"
[[ "${WEIR_ENV}" =~ ^[a-z0-9-]+$ ]] || die "WEIR_ENV must be lower-case letters, digits or '-'"
[[ "${CONFIG_SOURCE}" =~ ^(file|ssm)$ ]] || die "WEIR_CONFIG_SOURCE must be file or ssm"
[[ -n "${RELEASE_ARG}" && -d "${RELEASE_ARG}" ]] || die "usage: weir-deploy <image tag> <release dir>"
RELEASE_DIR="$(cd "${RELEASE_ARG}" && pwd -P)"
readonly RELEASE_DIR
readonly BUNDLE_COMPOSE="${RELEASE_DIR}/infra/compose"
command -v docker >/dev/null || die "docker is not installed"
command -v jq >/dev/null || die "jq is not installed (bootstrap.sh installs it)"
docker compose version >/dev/null || die "docker compose plugin is not installed"

# AWS region for the SSM config source and ECR logins, from IMDSv2 when not given.
aws_region() {
  if [[ -z "${AWS_REGION:-}" ]]; then
    local imds_token
    imds_token="$(curl -fsS -X PUT -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' http://169.254.169.254/latest/api/token)"
    AWS_REGION="$(curl -fsS -H "X-aws-ec2-metadata-token: ${imds_token}" http://169.254.169.254/latest/meta-data/placement/region)"
  fi
  export AWS_REGION
}

if [[ "${CONFIG_SOURCE}" == ssm ]]; then
  command -v aws >/dev/null || die "aws cli is not installed (needed for WEIR_CONFIG_SOURCE=ssm)"
  aws_region
fi

# One deploy at a time on this host.
exec 9>"${LOCK_FILE}"
flock -w 600 9 || die "another deploy is still running"

install -d -m 0750 "${WEIR_DIR}" "${CONFIG_DIR}"
install -d -m 0755 "${WEIR_DIR}/caddy" "${WEIR_DIR}/otel" "${WEIR_DIR}/walg"
# The local-file KEK directory (D-331). Created empty if missing and never touched after that: the
# operator owns its key file, mode and group (docs in infra/README.md); a release never writes it.
[[ -d "${WEIR_DIR}/kek" ]] || install -d -m 0750 "${WEIR_DIR}/kek"
cd "${WEIR_DIR}"

compose() { docker compose --project-directory "${WEIR_DIR}" "$@"; }

# Prints config entry $1 (compose-env, app-env, registry-pull); fails if it does not exist.
config_get() {
  case "${CONFIG_SOURCE}" in
    ssm)
      aws ssm get-parameter --with-decryption --name "${SSM_PREFIX}/$1" \
        --query Parameter.Value --output text
      ;;
    file)
      [[ -f "${CONFIG_DIR}/$1" ]] || return 1
      cat "${CONFIG_DIR}/$1"
      ;;
  esac
}
# Last value of KEY=... in .env, without surrounding quotes.
env_value() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\"'"; }
config_where() {
  if [[ "${CONFIG_SOURCE}" == ssm ]]; then echo "ssm:${SSM_PREFIX}/$1"; else echo "${CONFIG_DIR}/$1"; fi
}

# Writes stdin to $1 with mode $2 through a temporary file in the same directory and a rename, so
# readers (and bind-mounted containers) see the old or the new content, never a partial file.
write_atomic() {
  local dest="$1" mode="$2" tmp
  tmp="$(mktemp "$(dirname "${dest}")/.$(basename "${dest}").XXXXXX")" || return 1
  if cat >"${tmp}" && chmod "${mode}" "${tmp}" && mv -fT "${tmp}" "${dest}"; then
    return 0
  fi
  rm -f "${tmp}"
  return 1
}

# Copies $1 to $2 (mode $3) only when the content differs. Sets CHANGED=true|false; returns
# non-zero only on an error, so callers can `|| die` without mistaking "unchanged" for a failure.
CHANGED=false
install_config() {
  local src="$1" dest="$2" mode="$3"
  CHANGED=false
  # The bundle is untrusted data: a symlink could point at any file on the host.
  [[ -f "${src}" && ! -L "${src}" ]] || return 1
  if [[ -f "${dest}" ]] && cmp -s "${src}" "${dest}"; then
    return 0
  fi
  write_atomic "${dest}" "${mode}" <"${src}" || return 1
  CHANGED=true
}

# Rewrites TAG=... in .env.
set_env_tag() {
  { grep -v '^TAG=' .env || true; printf 'TAG=%s\n' "$1"; } | write_atomic .env 0600
}

# --- Snapshot and rollback ----------------------------------------------------------------------

# The last release that became healthy; written only after success, so a failed deploy never makes
# itself the rollback target.
previous_tag=""
if [[ -f RELEASE ]]; then
  previous_tag="$(head -n 1 RELEASE)"
  [[ "${previous_tag}" =~ ${TAG_PATTERN} ]] || die "RELEASE holds an invalid tag; fix ${WEIR_DIR}/RELEASE"
fi

rm -rf "${SNAPSHOT_DIR}"
install -d -m 0700 "${SNAPSHOT_DIR}"
for f in "${MANAGED_FILES[@]}"; do
  if [[ -f "${f}" ]]; then
    install -d -m 0700 "$(dirname "${SNAPSHOT_DIR}/${f}")"
    cp -p "${f}" "${SNAPSHOT_DIR}/${f}"
  fi
done

deploy_ok=false
stack_touched=false
caddy_changed=false
otel_changed=false

restore_files() {
  local f saved mode
  for f in "${MANAGED_FILES[@]}"; do
    saved="${SNAPSHOT_DIR}/${f}"
    if [[ -f "${saved}" ]]; then
      cmp -s "${saved}" "${f}" 2>/dev/null && continue
      mode="$(stat -c '%a' "${saved}")" || return 1
      write_atomic "${f}" "${mode}" <"${saved}" || return 1
    else
      rm -f "${f}"
    fi
  done
  # Hosts deployed before RELEASE was authoritative may hold a failed tag in .env.
  if [[ -f .env ]]; then set_env_tag "${previous_tag}" || return 1; fi
}

rollback() {
  set +e
  if [[ -z "${previous_tag}" ]]; then
    log "no previous release to roll back to; files left as written for investigation"
    return
  fi
  log "restoring the configuration of ${previous_tag}"
  if ! restore_files; then
    log "could not restore every file from ${SNAPSHOT_DIR}; restore them by hand"
    return
  fi
  if [[ "${stack_touched}" == true ]]; then
    log "rolling back to ${previous_tag}"
    compose up -d --remove-orphans --wait --wait-timeout "${WAIT_TIMEOUT_S}" ||
      log "rollback did not become healthy; investigate with 'docker compose ps' and 'docker compose logs'"
  fi
  if [[ "${caddy_changed}" == true ]]; then
    compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile ||
      log "Caddy did not reload the restored Caddyfile"
  fi
  if [[ "${otel_changed}" == true && "${stack_touched}" == true ]]; then
    compose restart otel-collector || log "otel-collector did not restart"
  fi
}

on_exit() {
  local status=$?
  if [[ "${deploy_ok}" != true ]]; then
    rollback
    log "release ${TAG} failed; see the errors above"
    exit "$((status == 0 ? 1 : status))"
  fi
}
trap on_exit EXIT

# --- Env files ----------------------------------------------------------------------------------

log "reading $(config_where compose-env)"
compose_env="$(config_get compose-env)" || die "cannot read $(config_where compose-env)"
{
  printf '%s\n' "${compose_env}" | grep -v '^TAG=' || true
  printf 'TAG=%s\n' "${TAG}"
} | write_atomic .env.next 0600 || die "cannot write .env"
unset compose_env
grep -q '^IMAGE_PREFIX=' .env.next || die "compose-env has no IMAGE_PREFIX"
mv -fT .env.next .env

# Backups (NFR-05) are on unless compose-env says PG_ARCHIVE_MODE=off (D-331); with them on, WAL-G
# needs somewhere to write.
archive_mode="$(env_value PG_ARCHIVE_MODE)"
archive_mode="${archive_mode:-on}"
[[ "${archive_mode}" =~ ^(on|off)$ ]] || die "PG_ARCHIVE_MODE must be on or off"
if [[ "${archive_mode}" == on && -z "$(env_value WALG_S3_PREFIX)" ]]; then
  die "compose-env has no WALG_S3_PREFIX; set it, or PG_ARCHIVE_MODE=off to run without backups"
fi

if app_env="$(config_get app-env 2>/dev/null)"; then
  printf '%s\n' "${app_env}" | write_atomic app.env 0600 || die "cannot write app.env"
else
  log "no $(config_where app-env); app.env left as is"
fi
unset app_env
[[ -f app.env ]] && chmod 0600 app.env

# --- Compose file and policy ---------------------------------------------------------------------

# Rejects anything in the resolved compose model that would give a container (and so whoever
# controls the bundle) root on the host: privileged mode, host namespaces, devices, added
# capabilities other than NET_BIND_SERVICE, weakened security options, other runtimes, builds,
# host networks, bind mounts other than the config directories, the KEK directory and the Postgres data path, env
# files other than app.env, file-backed secrets or configs, and volume driver options (a local
# volume with o=bind mounts any host path). Prints one line per violation.
compose_policy_violations() {
  local pgdata="$1"
  jq -r --arg dir "${WEIR_DIR}" --arg pgdata "${pgdata}" '
    def allowed_bind: . as $p
      | [$dir + "/caddy", $dir + "/otel", $dir + "/walg", $dir + "/kek", $pgdata] | index($p) != null;
    (.services // {} | to_entries[] | .key as $s | .value | (
      (select(.privileged == true) | "\($s): privileged"),
      (select(.build != null) | "\($s): build"),
      (select(.runtime != null) | "\($s): runtime \(.runtime)"),
      (select((.network_mode // "") | test("^(host|container:)")) | "\($s): network_mode \(.network_mode)"),
      (["pid", "ipc", "uts", "userns_mode", "cgroup"][] as $k
        | select((.[$k] // "") | test("^(host|container:)")) | "\($s): \($k) \(.[$k])"),
      (select((.devices // []) | length > 0) | "\($s): devices"),
      (select((.device_cgroup_rules // []) | length > 0) | "\($s): device_cgroup_rules"),
      (select(.cgroup_parent != null) | "\($s): cgroup_parent"),
      (select(.volumes_from != null) | "\($s): volumes_from"),
      (select(.label_file != null) | "\($s): label_file"),
      ((.cap_add // [])[] | select(. != "NET_BIND_SERVICE" and . != "CAP_NET_BIND_SERVICE")
        | "\($s): cap_add \(.)"),
      ((.security_opt // [])[] | select(test("^no-new-privileges([:=]true)?$") | not)
        | "\($s): security_opt \(.)"),
      ((.volumes // [])[] | select(.type != "bind" and .type != "volume" and .type != "tmpfs")
        | "\($s): volume type \(.type)"),
      ((.volumes // [])[] | select(.type == "bind") | .source | select(allowed_bind | not)
        | "\($s): bind mount \(.)"),
      ((.env_file // [])[] | (.path // .) | select(. != $dir + "/app.env")
        | "\($s): env_file \(.)")
    )),
    (.volumes // {} | to_entries[]
      | select((.value.driver // "local") != "local" or (.value.driver_opts // {} | length) > 0
               or .value.external == true)
      | "volume \(.key): driver, driver_opts or external"),
    (.networks // {} | to_entries[]
      | select((.value.driver // "bridge") != "bridge" or .value.external == true)
      | "network \(.key): driver \(.value.driver // "external")"),
    (.secrets // {} | keys[] | "secret \(.)"),
    (.configs // {} | keys[] | "config \(.)")
  '
}

check_compose_policy() {
  local model violations pgdata
  pgdata="$(env_value PGDATA_HOST_PATH)"
  pgdata="${pgdata:-/mnt/pgdata}"
  # Every profile the host ever runs: default (up), tools (migrate), backup (systemd timer).
  model="$(compose --profile tools --profile backup config --format json --no-env-resolution)" ||
    die "docker-compose.yml does not validate with the fetched .env"
  violations="$(printf '%s' "${model}" | compose_policy_violations "${pgdata}")" ||
    die "cannot evaluate the compose policy"
  if [[ -n "${violations}" ]]; then
    printf '%s\n' "${violations}" | sed 's/^/  policy: /' >&2
    die "docker-compose.yml breaks the host policy; release ${TAG} not started"
  fi
}

install_config "${BUNDLE_COMPOSE}/docker-compose.yml" docker-compose.yml 0644 ||
  die "bundle has no usable infra/compose/docker-compose.yml"
check_compose_policy

otel_selected="$(env_value OTEL_COLLECTOR_CONFIG)"
[[ "${otel_selected:-otel-collector.yaml}" =~ ^otel-collector(\.otlp)?\.yaml$ ]] ||
  die "OTEL_COLLECTOR_CONFIG must be otel-collector.yaml or otel-collector.otlp.yaml"

# --- Images -------------------------------------------------------------------------------------

# Any OCI registry (ADR 0002): the host is REGISTRY_HOST, else the first part of IMAGE_PREFIX.
# A first part without '.' or ':' is a Docker Hub namespace (IMAGE_PREFIX=acme).
image_prefix="$(env_value IMAGE_PREFIX)"
registry="$(env_value REGISTRY_HOST)"
if [[ -z "${registry}" ]]; then
  registry="${image_prefix%%/*}"
  [[ "${image_prefix}" == */* && ( "${registry}" == *.* || "${registry}" == *:* || "${registry}" == localhost ) ]] ||
    registry=docker.io
fi
[[ "${registry}" =~ ^[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "cannot tell the registry host from IMAGE_PREFIX; set REGISTRY_HOST"

registry_pull="$(config_get registry-pull 2>/dev/null || true)"
if [[ -z "${registry_pull}" && "${CONFIG_SOURCE}" == ssm ]]; then
  registry_pull="$(config_get ghcr-pull 2>/dev/null || true)"
fi
if [[ "${registry_pull}" == *:* ]]; then
  log "logging in to ${registry}"
  printf '%s' "${registry_pull#*:}" | docker login "${registry}" --username "${registry_pull%%:*}" --password-stdin >/dev/null ||
    die "registry login failed"
elif [[ "${registry}" =~ ^[0-9]+\.dkr\.ecr\.([a-z0-9-]+)\.amazonaws\.com$ ]]; then
  command -v aws >/dev/null || die "aws cli is needed to log in to ECR"
  log "logging in to ${registry} with the instance role"
  aws ecr get-login-password --region "${BASH_REMATCH[1]}" |
    docker login "${registry}" --username AWS --password-stdin >/dev/null || die "ECR login failed"
fi
unset registry_pull

log "pulling images for ${TAG}"
compose --profile tools pull --quiet || die "pulling images failed"

# --- Config files -------------------------------------------------------------------------------

# Validate the new Caddyfile with the new Caddy image before installing it, so a bad file never
# reaches the running proxy (a failed `caddy reload` would otherwise surface after the apps are up).
if ! cmp -s "${BUNDLE_COMPOSE}/Caddyfile" caddy/Caddyfile 2>/dev/null; then
  [[ -f "${BUNDLE_COMPOSE}/Caddyfile" && ! -L "${BUNDLE_COMPOSE}/Caddyfile" ]] ||
    die "bundle has no usable infra/compose/Caddyfile"
  staged_caddyfile="$(mktemp "${WEIR_DIR}/caddy/.Caddyfile.validate.XXXXXX")"
  cat "${BUNDLE_COMPOSE}/Caddyfile" >"${staged_caddyfile}"
  chmod 0644 "${staged_caddyfile}"
  log "validating the new Caddyfile"
  if ! compose run --rm --no-deps -T -v "${staged_caddyfile}:/tmp/Caddyfile.next:ro" --entrypoint caddy \
    caddy validate --config /tmp/Caddyfile.next --adapter caddyfile; then
    rm -f "${staged_caddyfile}"
    die "the new Caddyfile does not validate; release ${TAG} not started"
  fi
  rm -f "${staged_caddyfile}"
fi

install_config "${BUNDLE_COMPOSE}/Caddyfile" caddy/Caddyfile 0644 || die "cannot install Caddyfile"
caddy_changed="${CHANGED}"
for otel_config in otel-collector.yaml otel-collector.otlp.yaml; do
  install_config "${BUNDLE_COMPOSE}/${otel_config}" "otel/${otel_config}" 0644 ||
    die "cannot install ${otel_config}"
  if [[ "${CHANGED}" == true ]]; then otel_changed=true; fi
done
install_config "${BUNDLE_COMPOSE}/walg/backup.sh" walg/backup.sh 0755 || die "cannot install walg/backup.sh"

# The backup units are host-owned (bootstrap.sh installs them); a deploy only makes sure they run,
# or, with backups off (D-331), that they do not.
if [[ "${archive_mode}" == off ]]; then
  log "WARNING: PG_ARCHIVE_MODE=off: no WAL archiving and no base backups; the database has no backup"
  if systemctl cat weir-walg-backup.timer >/dev/null 2>&1; then
    systemctl disable --now weir-walg-backup.timer >/dev/null || die "cannot disable weir-walg-backup.timer"
  fi
elif systemctl cat weir-walg-backup.timer >/dev/null 2>&1; then
  systemctl enable --now weir-walg-backup.timer >/dev/null || die "cannot enable weir-walg-backup.timer"
else
  log "WARNING: weir-walg-backup.timer is not installed; re-run bootstrap.sh (no nightly base backups)"
fi

# --- Release ------------------------------------------------------------------------------------

stack_touched=true
log "running migrations"
compose run --rm migrate || die "migrations failed; release ${TAG} not started"

log "starting release ${TAG}"
if ! compose up -d --remove-orphans --wait --wait-timeout "${WAIT_TIMEOUT_S}"; then
  compose ps >&2 || true
  die "release ${TAG} did not become healthy"
fi

if [[ "${caddy_changed}" == true ]]; then
  log "reloading Caddy"
  compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile || die "Caddy rejected the new Caddyfile"
fi
if [[ "${otel_changed}" == true ]]; then
  log "restarting otel-collector"
  compose restart otel-collector || die "otel-collector did not restart"
fi

printf '%s\n' "${TAG}" | write_atomic RELEASE 0644 || die "cannot write RELEASE"
deploy_ok=true

# --- Clean-up (the release is live; nothing below can fail it) ----------------------------------

# Files the single-file bind mounts used before the config directories existed.
rm -f Caddyfile otel-collector.yaml otel-collector.otlp.yaml

# Keep the images of this release and of the previous one, so a rollback (automatic on the next
# failed deploy, or by hand) never needs the registry. Images still used by a container are kept by
# Docker anyway; everything else, of any age, goes.
keep="$(
  {
    compose --profile tools --profile backup config --images
    if [[ -n "${previous_tag}" ]]; then
      # Shell variables override .env in compose interpolation; `env` because TAG is readonly here.
      env TAG="${previous_tag}" docker compose --project-directory "${WEIR_DIR}" \
        --profile tools --profile backup config --images
      if [[ -f "${SNAPSHOT_DIR}/docker-compose.yml" && -f "${SNAPSHOT_DIR}/.env" ]]; then
        env TAG="${previous_tag}" docker compose --project-directory "${WEIR_DIR}" \
          -f "${SNAPSHOT_DIR}/docker-compose.yml" --env-file "${SNAPSHOT_DIR}/.env" \
          --profile tools --profile backup config --images
      fi
    fi
  } 2>/dev/null | sort -u
)" || true
if [[ -n "${keep}" ]]; then
  docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -v ':<none>$' | sort -u |
    grep -vxF -f <(printf '%s\n' "${keep}") |
    while read -r image; do
      docker image rm "${image}" >/dev/null 2>&1 || true
    done || true
  docker image prune --force >/dev/null || true
else
  log "could not list the images to keep; skipped image clean-up"
fi

log "release ${TAG} is running"
compose ps --format 'table {{.Service}}\t{{.Status}}' || true
