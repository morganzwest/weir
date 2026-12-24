#!/usr/bin/env bash
# Tests for the host deploy scripts (T0.6): infra/scripts/deploy.sh (weir-deploy),
# modules/host-bootstrap/files/weir-deploy-bundle and weir-metadata-guard.
#
# Runs as root in a throwaway Linux container with the Docker CLI and compose plugin; no Docker
# daemon is needed. `docker compose config` is the real one (so the compose policy is checked against
# the real docker-compose.yml); every other docker, systemctl and iptables call is a stub that logs.
#
#   docker run --rm -v "$PWD:/repo:ro" -w /repo docker:cli \
#     sh -c 'apk add -q bash jq coreutils util-linux findutils diffutils tar gzip && bash infra/scripts/tests/deploy-test.sh'

set -Eeuo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
readonly REPO
readonly DEPLOY="${REPO}/infra/scripts/deploy.sh"
readonly BUNDLE_SCRIPT="${REPO}/infra/terraform/modules/host-bootstrap/files/weir-deploy-bundle"
readonly GUARD="${REPO}/infra/terraform/modules/host-bootstrap/files/weir-metadata-guard"
REAL_DOCKER="$(command -v docker)"
readonly REAL_DOCKER

[[ "${EUID}" -eq 0 ]] || { echo "run as root in a container" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
STUBS="${WORK}/stubs"
mkdir -p "${STUBS}"
export CALLS="${WORK}/calls.log" REAL_DOCKER

# --- Stubs ----------------------------------------------------------------------------------------

cat >"${STUBS}/docker" <<'STUB'
#!/usr/bin/env bash
# Real `compose config` and `compose version`; everything else is logged and simulated.
args=" $* "
if [[ "${args}" == *" compose "* && ( "${args}" == *" config "* || "${args}" == *" version "* ) ]]; then
  exec "${REAL_DOCKER}" "$@"
fi
tag="$(sed -n 's/^TAG=//p' "${WEIR_DIR}/.env" 2>/dev/null | tail -n 1)"
printf 'docker %s [TAG=%s]\n' "$*" "${tag}" >>"${CALLS}"
case "${args}" in
  *" pull "*) [[ "${FAIL_PULL:-}" != "${tag}" ]] ;;
  *" caddy validate "*) [[ "${FAIL_CADDY_VALIDATE:-}" != true ]] ;;
  *" run --rm migrate "*) [[ "${FAIL_MIGRATE:-}" != "${tag}" ]] ;;
  *" up "*) [[ "${FAIL_UP:-}" != "${tag}" ]] ;;
  *" image ls "*) printf '%s\n' ${IMAGES:-} ;;
  *) exit 0 ;;
esac
STUB
cat >"${STUBS}/systemctl" <<'STUB'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >>"${CALLS}"
STUB
cat >"${STUBS}/iptables" <<'STUB'
#!/usr/bin/env bash
# Simulates chains in a directory: -N fails when the chain exists, -C fails when the rule is absent.
state="${IPT_STATE:?}"
[[ "$1" == -w ]] && shift 2
op="$1" chain="$2"
shift 2
rule="$*"
case "${op}" in
  -N) [[ ! -e "${state}/${chain}" ]] && touch "${state}/${chain}" ;;
  -F) : >"${state}/${chain}" ;;
  -A) printf '%s\n' "${rule}" >>"${state}/${chain}" ;;
  -I) [[ "$1" =~ ^[0-9]+$ ]] && { shift; rule="$*"; }
      { printf '%s\n' "${rule}"; cat "${state}/${chain}" 2>/dev/null; } >"${state}/.tmp"
      mv "${state}/.tmp" "${state}/${chain}" ;;
  -C) grep -qxF -- "${rule}" "${state}/${chain}" 2>/dev/null ;;
  *) exit 2 ;;
esac
STUB
chmod +x "${STUBS}"/*
export PATH="${STUBS}:${PATH}"

# --- Helpers --------------------------------------------------------------------------------------

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() { printf 'FAIL %s\n' "$1"; failures=$((failures + 1)); }
check() { local name="$1"; shift; if "$@"; then pass "${name}"; else fail "${name}"; fi; }

new_host() {
  export WEIR_DIR="${WORK}/host-$1"
  export DEPLOY_LOCK_FILE="${WORK}/lock-$1"
  export WEIR_CONFIG_SOURCE=file WEIR_ENV=test
  mkdir -p "${WEIR_DIR}/config"
  sed "s#^PGDATA_HOST_PATH=.*#PGDATA_HOST_PATH=${WORK}/pgdata#" \
    "${REPO}/infra/compose/production.env.example" >"${WEIR_DIR}/config/compose-env"
  : >"${CALLS}"
}

# Release bundle directory for tag $1, from the repository's files.
make_release() {
  local dir="${WEIR_DIR}/releases/$1"
  mkdir -p "${dir}/infra/compose/walg"
  cp "${REPO}"/infra/compose/{docker-compose.yml,Caddyfile,otel-collector.yaml,otel-collector.otlp.yaml} "${dir}/infra/compose/"
  cp "${REPO}/infra/compose/walg/backup.sh" "${dir}/infra/compose/walg/"
  printf '%s' "${dir}"
}

deploy() { bash "${DEPLOY}" "$1" "${WEIR_DIR}/releases/$1" >"${WORK}/out.log" 2>&1; }
tag_in_env() { sed -n 's/^TAG=//p' "${WEIR_DIR}/.env" | tail -n 1; }
called() { grep -q -- "$1" "${CALLS}"; }

# --- deploy.sh ------------------------------------------------------------------------------------

new_host main
make_release aaa >/dev/null
if deploy aaa; then pass "first deploy succeeds"; else fail "first deploy succeeds"; cat "${WORK}/out.log"; fi
check "RELEASE records the healthy tag" grep -qx aaa "${WEIR_DIR}/RELEASE"
check "Caddyfile is installed in caddy/" cmp -s "${REPO}/infra/compose/Caddyfile" "${WEIR_DIR}/caddy/Caddyfile"
check "collector configs are installed in otel/" test -f "${WEIR_DIR}/otel/otel-collector.otlp.yaml"
check ".env is 0600" test "$(stat -c %a "${WEIR_DIR}/.env")" = 600
check "migrations run before up" bash -c "grep -n 'run --rm migrate' '${CALLS}' | head -1 | cut -d: -f1 | { read -r m; u=\$(grep -n ' up ' '${CALLS}' | head -1 | cut -d: -f1); [ \"\$m\" -lt \"\$u\" ]; }"
check "the backup timer is enabled" called "systemctl enable --now weir-walg-backup.timer"

# A failed release restores every file and starts the previous tag again.
release="$(make_release bbb)"
printf '\n# changed in bbb\n' >>"${release}/infra/compose/Caddyfile"
printf '\n# changed in bbb\n' >>"${release}/infra/compose/otel-collector.yaml"
cp "${WEIR_DIR}/caddy/Caddyfile" "${WORK}/caddy-aaa"
# A host deployed by the old script could hold a failed tag in .env; RELEASE must win.
sed -i 's/^TAG=.*/TAG=zzz-failed/' "${WEIR_DIR}/.env"
: >"${CALLS}"
if FAIL_UP=bbb deploy bbb; then fail "unhealthy release fails the deploy"; else pass "unhealthy release fails the deploy"; fi
check "RELEASE still names the previous release" grep -qx aaa "${WEIR_DIR}/RELEASE"
check ".env is restored with the previous tag" test "$(tag_in_env)" = aaa
check "Caddyfile is restored" cmp -s "${WORK}/caddy-aaa" "${WEIR_DIR}/caddy/Caddyfile"
check "collector config is restored" cmp -s "${REPO}/infra/compose/otel-collector.yaml" "${WEIR_DIR}/otel/otel-collector.yaml"
check "rollback starts the previous tag" called "up -d --remove-orphans --wait --wait-timeout 300 \[TAG=aaa\]"
check "Caddy reloads the restored Caddyfile" called "exec -T caddy caddy reload"

# A Caddyfile that does not validate never reaches the proxy, and nothing is started.
release="$(make_release ccc)"
printf '\nnot valid {\n' >>"${release}/infra/compose/Caddyfile"
: >"${CALLS}"
if FAIL_CADDY_VALIDATE=true deploy ccc; then fail "invalid Caddyfile fails the deploy"; else pass "invalid Caddyfile fails the deploy"; fi
check "invalid Caddyfile is not installed" cmp -s "${WORK}/caddy-aaa" "${WEIR_DIR}/caddy/Caddyfile"
check "no migrations after a Caddyfile failure" bash -c "! grep -q 'run --rm migrate' '${CALLS}'"
check "no up after a Caddyfile failure" bash -c "! grep -q ' up ' '${CALLS}'"
check ".env keeps the previous tag after a Caddyfile failure" test "$(tag_in_env)" = aaa

# A write error is a failure, not "unchanged" (install_config error propagation).
make_release ddd >/dev/null
rm -f "${WEIR_DIR}/otel/otel-collector.otlp.yaml"
mkdir "${WEIR_DIR}/otel/otel-collector.otlp.yaml"
if deploy ddd; then fail "a config file that cannot be written fails the deploy"; else pass "a config file that cannot be written fails the deploy"; fi
check "the write error is reported" grep -q "cannot install otel-collector.otlp.yaml" "${WORK}/out.log"
rmdir "${WEIR_DIR}/otel/otel-collector.otlp.yaml"

# Compose policy: a bundle cannot ask Docker for host privileges.
policy_case() {
  local name="$1" tag="$2" script="$3" release
  release="$(make_release "${tag}")"
  awk "${script}" "${REPO}/infra/compose/docker-compose.yml" >"${release}/infra/compose/docker-compose.yml"
  : >"${CALLS}"
  if deploy "${tag}"; then
    fail "policy rejects ${name}"
  elif grep -q "breaks the host policy" "${WORK}/out.log" && ! called " pull "; then
    pass "policy rejects ${name}"
  else
    fail "policy rejects ${name}"; cat "${WORK}/out.log"
  fi
}
policy_case "privileged" p1 '{print} /^  caddy:$/ {print "    privileged: true"}'
policy_case "a host root bind mount" p2 '{print} /^      - caddy_data:\/data$/ {print "      - /:/host"}'
policy_case "pid: host" p3 '{print} /^  caddy:$/ {print "    pid: host"}'
policy_case "an added capability" p4 '{print} /^      - NET_BIND_SERVICE$/ {print "      - SYS_ADMIN"}'
policy_case "a volume with driver options" p5 '/^  caddy_data: \{\}$/ {print "  caddy_data:\n    driver_opts:\n      type: none\n      o: bind\n      device: /"; next} {print}'
policy_case "the docker socket" p6 '{print} /^      - caddy_data:\/data$/ {print "      - /var/run/docker.sock:/var/run/docker.sock"}'
policy_case "an env_file outside app.env" p7 '{print} /^  caddy:$/ {print "    env_file: [/etc/shadow]"}'
policy_case "seccomp unconfined" p8 '{print} /^    - no-new-privileges:true$/ && !done {print "    - seccomp:unconfined"; done=1}'
# shellcheck disable=SC2016 # $0 is awk's, not the shell's
policy_case "network_mode host" p9 '$0 == "    networks: [edge]" && !done {print "    network_mode: host"; done=1; next} {print}'
check "policy failures leave the running release alone" grep -qx aaa "${WEIR_DIR}/RELEASE"
check ".env keeps the previous tag after policy failures" test "$(tag_in_env)" = aaa

# Image clean-up keeps the current and the previous release, whatever their age.
make_release eee >/dev/null
prefix="$(sed -n 's/^IMAGE_PREFIX=//p' "${WEIR_DIR}/config/compose-env")"
export IMAGES="${prefix}/weir-web:aaa ${prefix}/weir-web:eee ${prefix}/weir-web:old ${prefix}/weir-migrate:aaa caddy:2.0.0-alpine caddy:2.11.9-alpine"
: >"${CALLS}"
if deploy eee; then pass "deploy after failures succeeds"; else fail "deploy after failures succeeds"; cat "${WORK}/out.log"; fi
unset IMAGES
check "previous release images are kept" bash -c "! grep -q 'image rm ${prefix}/weir-web:aaa ' '${CALLS}' && ! grep -q 'image rm ${prefix}/weir-migrate:aaa ' '${CALLS}'"
check "current release images are kept" bash -c "! grep -q 'image rm ${prefix}/weir-web:eee ' '${CALLS}' && ! grep -q 'image rm caddy:2.11.9-alpine ' '${CALLS}'"
check "older images are removed" bash -c "grep -q 'image rm ${prefix}/weir-web:old ' '${CALLS}' && grep -q 'image rm caddy:2.0.0-alpine ' '${CALLS}'"
check "no age-based prune of all images" bash -c "! grep -q 'prune --all' '${CALLS}'"
check "RELEASE advances" grep -qx eee "${WEIR_DIR}/RELEASE"
check "the KEK directory exists for the local-file key (D-331)" test -d "${WEIR_DIR}/kek"

# Backups (D-331): with archiving on, a missing WAL-G target stops the deploy before any pull; with
# PG_ARCHIVE_MODE=off the release runs and the nightly timer is turned off.
new_host nobackup
sed -i 's#^WALG_S3_PREFIX=.*#WALG_S3_PREFIX=#' "${WEIR_DIR}/config/compose-env"
make_release hhh >/dev/null
if deploy hhh; then
  fail "backups on without WALG_S3_PREFIX fail the deploy"
elif grep -q "no WALG_S3_PREFIX" "${WORK}/out.log" && ! called " pull "; then
  pass "backups on without WALG_S3_PREFIX fail the deploy"
else
  fail "backups on without WALG_S3_PREFIX fail the deploy"; cat "${WORK}/out.log"
fi
printf 'PG_ARCHIVE_MODE=off\n' >>"${WEIR_DIR}/config/compose-env"
: >"${CALLS}"
if deploy hhh; then pass "PG_ARCHIVE_MODE=off deploys without a WAL-G target"; else fail "PG_ARCHIVE_MODE=off deploys without a WAL-G target"; cat "${WORK}/out.log"; fi
check "PG_ARCHIVE_MODE=off disables the backup timer" called "systemctl disable --now weir-walg-backup.timer"
check "PG_ARCHIVE_MODE=off never enables the backup timer" bash -c "! grep -q 'systemctl enable --now weir-walg-backup.timer' '${CALLS}'"
check "Postgres gets archive_mode=off" bash -c "docker compose --project-directory '${WEIR_DIR}' config 2>/dev/null | grep -q 'archive_mode=off'"
printf 'PG_ARCHIVE_MODE=maybe\n' >>"${WEIR_DIR}/config/compose-env"
make_release iii >/dev/null
if deploy iii; then fail "PG_ARCHIVE_MODE accepts only on or off"; else check "PG_ARCHIVE_MODE accepts only on or off" grep -q "must be on or off" "${WORK}/out.log"; fi

# --- weir-deploy-bundle --------------------------------------------------------------------------

new_host bundle
cat >"${WORK}/fake-deploy" <<'STUB'
#!/usr/bin/env bash
printf 'weir-deploy %s\n' "$*" >>"${CALLS}"
STUB
chmod +x "${WORK}/fake-deploy"
export WEIR_DEPLOY_BIN="${WORK}/fake-deploy"

src="${WORK}/bundle-src"
mkdir -p "${src}/infra/compose" "${src}/infra/scripts"
cp "${REPO}/infra/compose/docker-compose.yml" "${src}/infra/compose/"
printf '#!/bin/sh\ntouch %s/pwned\n' "${WORK}" >"${src}/infra/scripts/deploy.sh"
tar -czf "${WORK}/good.tar.gz" -C "${src}" infra
if bash "${BUNDLE_SCRIPT}" fff <"${WORK}/good.tar.gz" >"${WORK}/out.log" 2>&1; then
  pass "bundle entry point accepts a plain bundle"
else
  fail "bundle entry point accepts a plain bundle"; cat "${WORK}/out.log"
fi
check "the host's weir-deploy runs on the release directory" called "weir-deploy fff ${WEIR_DIR}/releases/fff"
check "a deploy.sh inside the bundle is never run" test ! -e "${WORK}/pwned"

ln -s /etc/shadow "${src}/infra/compose/Caddyfile"
tar -czf "${WORK}/symlink.tar.gz" -C "${src}" infra
: >"${CALLS}"
if bash "${BUNDLE_SCRIPT}" ggg <"${WORK}/symlink.tar.gz" >"${WORK}/out.log" 2>&1; then
  fail "bundle with a symlink is rejected"
else
  check "bundle with a symlink is rejected" bash -c "! grep -q weir-deploy '${CALLS}'"
fi
unset WEIR_DEPLOY_BIN

# --- weir-metadata-guard ---------------------------------------------------------------------------

export IPT_STATE="${WORK}/ipt"
mkdir -p "${IPT_STATE}"
sh "${GUARD}" >/dev/null
sh "${GUARD}" >/dev/null
check "guard jumps from DOCKER-USER once (idempotent)" test "$(grep -c WEIR-METADATA "${IPT_STATE}/DOCKER-USER")" = 1
check "guard rejects metadata from every network by default" bash -c "! grep -q weir-egress '${IPT_STATE}/WEIR-METADATA' && grep -q REJECT '${IPT_STATE}/WEIR-METADATA'"
sh "${GUARD}" --allow-egress >/dev/null
check "guard lets only weir-egress through when allowed" test "$(head -n 1 "${IPT_STATE}/WEIR-METADATA")" = "-i weir-egress -j RETURN"
check "guard keeps one chain after re-runs" test "$(wc -l <"${IPT_STATE}/WEIR-METADATA")" = 3

echo
if ((failures > 0)); then
  echo "${failures} check(s) failed"
  exit 1
fi
echo "all checks passed"
