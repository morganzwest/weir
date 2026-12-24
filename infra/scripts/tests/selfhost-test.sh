#!/usr/bin/env bash
# Tests for the self-host files (SH3.1, SH3.2): infra/selfhost/{install.sh,weirctl,build-bundle.sh}
# and the 8 GB compose profile. Quick, and safe anywhere: `docker compose config` is the real one,
# every other docker call is a stub that logs. selfhost-install-test.sh does a real install.
#
# Runs as root in a throwaway Linux container with the Docker CLI and compose plugin:
#
#   docker run --rm -v "$PWD:/repo:ro" -w /repo docker:cli \
#     sh -c 'apk add -q bash jq coreutils util-linux findutils diffutils tar gzip openssl curl grep && bash infra/scripts/tests/selfhost-test.sh'

set -Eeuo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
readonly REPO
readonly SELFHOST="${REPO}/infra/selfhost"
REAL_DOCKER="$(command -v docker)"
REAL_CURL="$(command -v curl)"
export REAL_DOCKER REAL_CURL

[[ "${EUID}" -eq 0 ]] || { echo "run as root in a container" >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT
export WORK CALLS="${WORK}/calls.log"
mkdir -p "${WORK}/stubs" "${WORK}/releases"

# --- Stubs ----------------------------------------------------------------------------------------

cat >"${WORK}/stubs/docker" <<'STUB'
#!/usr/bin/env bash
# Real `compose config` and `compose version`; everything else is logged and simulated. The state of
# the pretend stack is ${WEIR_DIR}.state: "up" when it runs.
args=" $* "
case "${args}" in
  *" compose version "*) echo "${COMPOSE_VERSION:-2.40.0}"; exit ;;
  *" compose "*" config "* | *" compose config "*) exec "${REAL_DOCKER}" "$@" ;;
esac
tag="$(sed -n 's/^TAG=//p' "${WEIR_DIR}/.env" 2>/dev/null | tail -n 1)"
printf 'docker %s [TAG=%s]\n' "$*" "${tag}" >>"${CALLS}"
state="${WEIR_DIR}.state"
case "${args}" in
  *" info "*) ;;
  *" version "*) echo 29.0.0 ;;
  *" run --rm -T migrate "*) [[ "${FAIL_MIGRATE:-}" != "${tag}" ]] ;;
  *" up "*" postgres "*) mkdir -p "${WEIR_DIR}/data/postgres/pgdata" ;;
  *" up "*) [[ "${FAIL_UP:-}" != "${tag}" ]] && echo up >"${state}" ;;
  *" down "* | *" stop "*) rm -f "${state}" ;;
  *" pg_dump "*) echo "dump of ${tag}" ;;
  *" pg_restore "*) cat >/dev/null ;;
  *"exists (select 1 from organisations)"*) echo "${HAS_ORGANISATION:-f}" ;;
  *"to_regclass"*) echo t ;;
  *" ps "*"{{.Service}} {{.State}}"*)
    [[ ! -f "${state}" ]] || for s in caddy web api engine embeddings sandbox postgres; do echo "${s} running healthy"; done ;;
  *" pull "*) [[ "${FAIL_PULL:-}" != "${tag}" ]] ;;
esac
STUB
cat >"${WORK}/stubs/curl" <<'STUB'
#!/usr/bin/env bash
# Release files come from ${WORK}/releases, health checks succeed, anything else is offline.
out="" url=""
while (($# > 0)); do
  case "$1" in -o) out="$2"; shift ;; http*) url="$1" ;; esac
  shift
done
case "${url}" in
  https://releases.test/*) cp "${WORK}/releases/${url#https://releases.test/}" "${out}" 2>/dev/null || exit 22 ;;
  */health) [[ "${HTTPS_DOWN:-}" != true ]] ;;
  *checkip*) echo "${PUBLIC_IP:-203.0.113.9}" ;;
  *) exit 6 ;;
esac
STUB
cat >"${WORK}/stubs/getent" <<'STUB'
#!/usr/bin/env bash
[[ -n "${DNS_ANSWER:-}" ]] && printf '%s STREAM %s\n' "${DNS_ANSWER}" "$2"
STUB
printf '#!/bin/sh\necho "10.0.0.5 172.17.0.1"\n' >"${WORK}/stubs/hostname"
printf '#!/bin/sh\nexit 0\n' >"${WORK}/stubs/sleep"
chmod +x "${WORK}"/stubs/*
export PATH="${WORK}/stubs:${PATH}"
printf 'MemTotal:        7900000 kB\n' >"${WORK}/meminfo-8gb"
printf 'MemTotal:        3900000 kB\n' >"${WORK}/meminfo-4gb"

# --- Helpers --------------------------------------------------------------------------------------

failures=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1"
  failures=$((failures + 1))
}
check() { local name="$1"; shift; if "$@"; then pass "${name}"; else fail "${name}"; fi; }
not() { ! "$@"; }
called() { grep -q -- "$1" "${CALLS}"; }
output_has() { grep -qF -- "$1" "${WORK}/out.log"; }
expect_ok() { local name="$1"; shift; if "$@" >"${WORK}/out.log" 2>&1; then pass "${name}"; else fail "${name}"; cat "${WORK}/out.log"; fi; }
expect_error() { # expect_error <name> <text the message must hold> <command...>
  local name="$1" text="$2"
  shift 2
  if "$@" >"${WORK}/out.log" 2>&1; then fail "${name} (it succeeded)"; cat "${WORK}/out.log"
  elif output_has "${text}"; then pass "${name}"
  else fail "${name} (other message)"; cat "${WORK}/out.log"; fi
}
new_host() {
  export WEIR_DIR="${WORK}/host-$1" WEIR_BIN_LINK="${WORK}/bin-$1" WEIR_LOCK_FILE="${WORK}/lock-$1"
  export WEIR_MEMINFO="${WORK}/meminfo-8gb" WEIR_RELEASE_URL=https://releases.test
  unset SMTP_URL EMAIL_FROM
  : >"${CALLS}"
}
release() {
  bash "${SELFHOST}/build-bundle.sh" "$1" registry.test/weir "${WORK}/releases/download/$1" >/dev/null
  rm -rf "${WORK}/releases/latest"
  mkdir -p "${WORK}/releases/latest"
  cp -R "${WORK}/releases/download/$1" "${WORK}/releases/latest/download"
}
# Disk and processor counts belong to the machine running the test, so --skip-checks where the
# checks themselves are not under test.
install_weir() { sh "${WORK}/releases/latest/download/install.sh" --yes --skip-checks "$@"; }
weirctl() { bash "${WEIR_DIR}/weirctl" "$@"; }
value() { sed -n "s/^$1=//p" "${WEIR_DIR}/.env" | tail -n 1; }
fingerprint_host() { (cd "${WEIR_DIR}" && find . -type f -exec sha256sum {} + -o -type d -print | sort; stat -c '%n %a %Y' .env app.env kek/kek VERSION); }

# --- Release bundle -------------------------------------------------------------------------------

release v1.0.0
bash "${SELFHOST}/build-bundle.sh" v1.0.0 registry.test/weir "${WORK}/again" >/dev/null
check "the bundle is the same every time" cmp -s "${WORK}/again/SHA256SUMS" "${WORK}/releases/latest/download/SHA256SUMS"
check "SHA256SUMS matches both files" bash -c "cd '${WORK}/again' && sha256sum --check --status SHA256SUMS"
expect_error "the source copy of install.sh refuses to run" "source copy" sh "${SELFHOST}/install.sh"

new_host tampered
cp -R "${WORK}/releases" "${WORK}/releases-good"
printf 'x' >>"${WORK}/releases/download/v1.0.0/weir-selfhost.tar.gz"
expect_error "a changed bundle is refused" "does not match its checksum" install_weir --local
check "nothing is installed from a changed bundle" test ! -e "${WEIR_DIR}"
rm -rf "${WORK}/releases" && mv "${WORK}/releases-good" "${WORK}/releases"

size="$(stat -c %s "${WORK}/releases/latest/download/install.sh")"
head -c "$((size - 12))" "${WORK}/releases/latest/download/install.sh" >"${WORK}/cut.sh"
check "a download that is cut off runs nothing" test -z "$(sh "${WORK}/cut.sh" --local --yes 2>/dev/null || true)"

# --- First install, trial -------------------------------------------------------------------------

new_host trial
expect_ok "a --local install succeeds" install_weir --local
check "it prints the one-time set-up link" output_has "http://localhost:8080/setup?token=$(value WEIR_SETUP_TOKEN)"
check "the set-up token is 64 hex characters" grep -Eqx '[0-9a-f]{64}' <(value WEIR_SETUP_TOKEN)
check ".env is 0600" test "$(stat -c %a "${WEIR_DIR}/.env")" = 600
check "app.env is 0600" test "$(stat -c %a "${WEIR_DIR}/app.env")" = 600
check "the encryption key is 0440 root:65532" test "$(stat -c '%a %u:%g' "${WEIR_DIR}/kek/kek")" = "440 0:65532"
check "the encryption key is 32 bytes in hex" grep -Eqx '[0-9a-f]{64}' "${WEIR_DIR}/kek/kek"
leaked=""
for name in POSTGRES_SUPERUSER_PASSWORD WEIR_OWNER_PASSWORD WEIR_APP_PASSWORD SANDBOX_SECRET \
  ENGINE_CAPABILITY_SECRET BETTER_AUTH_SECRET WEIR_VAPID_PRIVATE_KEY; do
  [[ -n "$(value "${name}")" ]] || leaked+=" ${name}(empty)"
  if output_has "$(value "${name}")" || called "$(value "${name}")"; then leaked+=" ${name}"; fi
done
if output_has "$(cat "${WEIR_DIR}/kek/kek")" || called "$(cat "${WEIR_DIR}/kek/kek")"; then leaked+=" key"; fi
check "no other secret is printed or put on a command line${leaked}" test -z "${leaked}"
check "every secret is different" test -z "$( (cut -d= -f2 "${WEIR_DIR}/.env" | grep -Ex '[0-9a-f]{64}'; cat "${WEIR_DIR}/kek/kek") | sort | uniq -d)"
check "the browser alert keys have the right length" test "$(value WEIR_VAPID_PUBLIC_KEY | tr -d '\n' | wc -c) $(value WEIR_VAPID_PRIVATE_KEY | tr -d '\n' | wc -c)" = "87 43"
check "migrations run before the apps start" bash -c "m=\$(grep -n 'migrate' '${CALLS}' | head -1 | cut -d: -f1); u=\$(grep -n 'up -d --remove-orphans' '${CALLS}' | head -1 | cut -d: -f1); [ \"\$m\" -lt \"\$u\" ]"
model="$(cd "${WEIR_DIR}" && "${REAL_DOCKER}" compose config --format json)"
check "a trial listens on loopback only" test "$(jq -r '[.services.caddy.ports[].host_ip] | unique | join(",")' <<<"${model}")" = 127.0.0.1
check "a trial advertises no public domain" test "$(jq -r '.services.web.environment.WEIR_DOMAIN' <<<"${model}")" = null

# --- Second run -----------------------------------------------------------------------------------

before="$(fingerprint_host)"
: >"${CALLS}"
expect_ok "a second run succeeds" install_weir --local
check "a second run says nothing changed" output_has "Nothing was changed"
check "a second run changes no file" test "${before}" = "$(fingerprint_host)"
check "a second run starts and stops nothing" not grep -Eq ' (up|run|pull|down|stop|restart) ' "${CALLS}"
HAS_ORGANISATION=t expect_ok "a second run after set-up succeeds" install_weir --local
check "the set-up link is not shown once Weir is set up" not output_has "setup?token="

# --- Uninstall and coming back --------------------------------------------------------------------

key_before="$(cat "${WEIR_DIR}/kek/kek")" env_before="$(sort "${WEIR_DIR}/.env" | sha256sum)"
expect_error "uninstall without an answer does nothing" "add --yes" weirctl uninstall
expect_ok "uninstall succeeds" weirctl uninstall --yes
check "uninstall keeps the data, key and settings" test -d "${WEIR_DIR}/data/postgres/pgdata" -a -f "${WEIR_DIR}/kek/kek" -a -f "${WEIR_DIR}/.env" -a -f "${WEIR_DIR}/app.env"
check "uninstall never removes volumes by itself" not called "--volumes"
check "uninstall removes the command" test ! -e "${WEIR_BIN_LINK}" -a ! -e "${WEIR_DIR}/weirctl"
expect_ok "installing again brings it back" install_weir
check "installing again keeps the encryption key" test "${key_before}" = "$(cat "${WEIR_DIR}/kek/kek")"
check "installing again keeps every secret" test "${env_before}" = "$(sort "${WEIR_DIR}/.env" | sha256sum)"
expect_error "deleting data needs the right name" "nothing was deleted" weirctl uninstall --delete-data --confirm wrong
expect_error "--yes alone never deletes data" "needs --confirm" weirctl uninstall --delete-data --yes
check "refused deletions keep the data" test -d "${WEIR_DIR}/data/postgres/pgdata"
expect_ok "uninstall --delete-data succeeds" weirctl uninstall --delete-data --confirm localhost
check "uninstall --delete-data removes everything" test ! -e "${WEIR_DIR}"

# --- Never over existing data ---------------------------------------------------------------------

new_host nokey
install_weir --local >/dev/null 2>&1
weirctl uninstall --yes >/dev/null 2>&1
mv "${WEIR_DIR}/kek/kek" "${WORK}/kept-key"
expect_error "data without its key stops the installer" "no encryption key" install_weir
check "no new key is made next to existing data" test ! -e "${WEIR_DIR}/kek/kek"
mv "${WORK}/kept-key" "${WEIR_DIR}/kek/kek"
mv "${WEIR_DIR}/.env" "${WORK}/kept-env"
expect_error "data without its settings stops the installer" "no settings file" install_weir --local
check "no new settings are made next to existing data" test ! -e "${WEIR_DIR}/.env"

new_host onlykey
mkdir -p "${WEIR_DIR}/kek"
printf '%064d\n' 7 >"${WEIR_DIR}/kek/kek"
expect_ok "a key put there beforehand is used" install_weir --local
check "a key put there beforehand is unchanged" test "$(cat "${WEIR_DIR}/kek/kek")" = "$(printf '%064d' 7)"

new_host deployed
mkdir -p "${WEIR_DIR}/config"
touch "${WEIR_DIR}/config/compose-env"
expect_error "a weir-deploy host is left alone" "managed by weir-deploy" install_weir --local

# --- Server checks, domain and email --------------------------------------------------------------

new_host small
export WEIR_MEMINFO="${WORK}/meminfo-4gb"
expect_error "4 GB of memory is refused" "needs an 8 GB server" sh "${WORK}/releases/latest/download/install.sh" --local --yes
check "a refused server is untouched" test ! -e "${WEIR_DIR}"

new_host domain
COMPOSE_VERSION=2.20.0 expect_error "an old Compose is refused" "too old" install_weir --local
expect_error "a missing domain is explained" "--domain" install_weir
expect_error "a URL is not a domain" "is not a domain name" install_weir --domain https://weir.example.com
expect_error "missing DNS records are named" "hooks.weir.example.com has no DNS record" install_weir --domain weir.example.com
DNS_ANSWER=198.51.100.1 expect_error "DNS for another server is refused" "and not at this server" install_weir --domain weir.example.com
check "a failed DNS check installs nothing" test ! -e "${WEIR_DIR}/.env"
export SMTP_URL='smtp://user:p%24ss-word@smtp.example.com:587' EMAIL_FROM='Weir <weir@example.com>'
DNS_ANSWER=203.0.113.9 expect_ok "a domain install succeeds behind address translation" install_weir --domain Weir.Example.com.
check "the link uses app.<domain>" output_has "https://app.weir.example.com/setup?token=$(value WEIR_SETUP_TOKEN)"
check "the mail password is not printed" not output_has 'p%24ss-word'
model="$(cd "${WEIR_DIR}" && "${REAL_DOCKER}" compose config --format json)"
check "email settings reach web and engine" test "$(jq -r '[.services.web, .services.engine] | map(.environment.SMTP_URL + .environment.EMAIL_FROM) | unique | .[]' <<<"${model}")" = "${SMTP_URL}${EMAIL_FROM}"
check "only the console gets the set-up token" test "$(jq -r '[.services | to_entries[] | select(.value.environment.WEIR_SETUP_TOKEN) | .key] | join(",")' <<<"${model}")" = web
check "the sandbox gets no secret but its own" test "$(jq -r '.services.sandbox.environment | keys | join(",")' <<<"${model}")" = "LOG_LEVEL,NODE_ENV,OTEL_SDK_DISABLED,SANDBOX_CONCURRENCY,SANDBOX_HOST,SANDBOX_PORT,SANDBOX_SECRET"
check "telemetry is off" test "$(jq -r '[.services.web, .services.api, .services.engine] | map(.environment.OTEL_SDK_DISABLED) | unique | join(",")' <<<"${model}")" = true
env WEIR_DOMAIN=wrong.example TAG=v9.9.9 bash "${WEIR_DIR}/weirctl" restart >/dev/null 2>&1
check "variables of the caller's shell do not leak in" bash -c "! grep -rq 'wrong.example' '${WEIR_DIR}'"

# --- Differences from the production stack --------------------------------------------------------

cp "${REPO}/infra/compose/production.env.example" "${WORK}/prod.env"
printf 'TAG=v1.0.0\n' >>"${WORK}/prod.env"
prod="$(env -u WEIR_DOMAIN "${REAL_DOCKER}" compose --env-file "${WORK}/prod.env" -f "${REPO}/infra/compose/docker-compose.yml" --profile tools config --format json --no-env-resolution)"
self="$(cd "${WEIR_DIR}" && "${REAL_DOCKER}" compose --profile tools config --format json --no-env-resolution)"
hardening='.services | del(.website, ."otel-collector", .walg, .postgres) | map_values({cap_add, cap_drop, security_opt, read_only, user, privileged, init, tmpfs, networks: (.networks | keys)})'
check "hardening and networks match production" diff <(jq -S "${hardening}" <<<"${prod}") <(jq -S "${hardening}" <<<"${self}")
# Settings production has and this profile leaves out on purpose: AWS, and the telemetry collector.
missing="$(jq -rn --argjson prod "${prod}" --argjson self "${self}" '
  ["web", "api", "engine", "sandbox", "migrate"][] as $s
  | (($prod.services[$s].environment | keys) - ($self.services[$s].environment | keys)
     - ["AWS_REGION", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_METRIC_EXPORT_INTERVAL"])[] | "\($s).\(.)"')"
check "no production setting is missing: ${missing:-none}" test -z "${missing}"
total="$(jq '[.services[].deploy.resources.limits.memory // "0" | tonumber] | add / 1048576' <<<"${self}")"
check "memory limits add up to ${total} MB, at most 6700" test "${total}" -le 6700
check "every service has a memory limit" test -z "$(jq -r '.services | to_entries[] | select(.key != "migrate" and .value.deploy.resources.limits.memory == null) | .key' <<<"${self}")"
check "only Caddy publishes ports" test "$(jq -r '[.services | to_entries[] | select(.value.ports) | .key] | join(",")' <<<"${self}")" = caddy

# --- Backup and restore ---------------------------------------------------------------------------

expect_ok "backup succeeds" weirctl backup
backup="$(find "${WEIR_DIR}/backups" -name 'weir-*.tar')"
check "a backup is private" test "$(stat -c %a "${backup}")" = 600
check "a backup holds no key" not grep -qa "$(cat "${WEIR_DIR}/kek/kek")" "${backup}"
expect_ok "the keys can be saved" weirctl backup --keys "${WORK}/keys.env"
check "the keys file is private and complete" bash -c "[ \$(stat -c %a '${WORK}/keys.env') = 600 ] && grep -qx \"WEIR_KEK=\$(cat '${WEIR_DIR}/kek/kek')\" '${WORK}/keys.env' && grep -q '^BETTER_AUTH_SECRET=.' '${WORK}/keys.env'"
expect_error "a keys file is never overwritten" "already exists" weirctl backup --keys "${WORK}/keys.env"
expect_error "restore asks first" "Add --yes" weirctl restore "${backup}"
expect_ok "restore succeeds" weirctl restore "${backup}" --yes
check "restore saves the current data first" test -n "$(find "${WEIR_DIR}/backups" -name '*before-restore.tar')"
cp "${backup}" "${WORK}/damaged.tar"
printf 'dXmp' | dd of="${WORK}/damaged.tar" bs=1 seek="$(($(grep -abo 'dump of' "${WORK}/damaged.tar" | head -1 | cut -d: -f1)))" conv=notrunc 2>/dev/null
expect_error "a damaged backup is refused" "is damaged" weirctl restore "${WORK}/damaged.tar" --yes
expect_error "another file is refused" "is not a Weir backup" weirctl restore "${WORK}/keys.env" --yes

source_keys="$(cat "${WEIR_DIR}/kek/kek")" source_secret="$(value BETTER_AUTH_SECRET)"
new_host elsewhere
install_weir --local >/dev/null 2>&1
own_key="$(cat "${WEIR_DIR}/kek/kek")"
expect_error "a backup sealed with another key is refused" "another encryption key" weirctl restore "${backup}" --yes
check "a refused restore keeps the key" test "$(cat "${WEIR_DIR}/kek/kek")" = "${own_key}"
FAIL_MIGRATE=v1.0.0 expect_error "a restore that does not start is undone" "nothing was restored" weirctl restore "${backup}" --keys "${WORK}/keys.env" --yes
check "an undone restore puts the key back" test "$(cat "${WEIR_DIR}/kek/kek")" = "${own_key}"
expect_ok "a backup restores on another server with its keys" weirctl restore "${backup}" --keys "${WORK}/keys.env" --yes
check "the restored server uses the backup's keys" test "$(cat "${WEIR_DIR}/kek/kek") $(value BETTER_AUTH_SECRET)" = "${source_keys} ${source_secret}"
check "the replaced key is kept" grep -rqx "WEIR_KEK=${own_key}" "${WEIR_DIR}/kek"

# --- Update ---------------------------------------------------------------------------------------

new_host update
install_weir --local >/dev/null 2>&1
expect_ok "update with nothing newer succeeds" weirctl update --yes
check "update with nothing newer does nothing" not called "pg_dump"
release v1.1.0
printf '# mine\n' >>"${WEIR_DIR}/app.env"
before="$(fingerprint_host | grep -v backups)"
expect_error "update asks first" "Add --yes" weirctl update
FAIL_PULL=v1.1.0 expect_error "a failed download leaves Weir running" "nothing was changed" weirctl update --yes
check "a failed download changes no file" test "$(cd "${WEIR_DIR}" && value TAG)" = v1.0.0
: >"${CALLS}"
FAIL_MIGRATE=v1.1.0 expect_error "a failed update goes back" "is running again with its data" weirctl update --yes
check "a failed update restores the data" called "alter database weir_incoming rename to weir"
check "a failed update starts the old version" bash -c "tail -n 3 '${CALLS}' | grep -q 'up -d --remove-orphans.*TAG=v1.0.0'"
check "a failed update puts the files back" test "$(fingerprint_host | grep -v backups | grep -v ' [0-9]*$')" = "$(grep -v ' [0-9]*$' <<<"${before}")"
FAIL_UP=v1.1.0 expect_error "a new version that does not start goes back" "is running again with its data" weirctl update --yes
: >"${CALLS}"
expect_ok "update succeeds" weirctl update --yes
check "update records the version" grep -qx v1.1.0 "${WEIR_DIR}/VERSION"
check "update backs up while the apps are stopped" bash -c "s=\$(grep -n ' stop ' '${CALLS}' | head -1 | cut -d: -f1); d=\$(grep -n 'pg_dump' '${CALLS}' | head -1 | cut -d: -f1); m=\$(grep -n 'migrate ' '${CALLS}' | head -1 | cut -d: -f1); [ \"\$s\" -lt \"\$d\" ] && [ \"\$d\" -lt \"\$m\" ]"
check "update keeps app.env" grep -qx '# mine' "${WEIR_DIR}/app.env"
expect_error "update never goes to an older version" "is older than the installed" weirctl update --version v1.0.0 --yes
expect_ok "the installer on an older release changes nothing" sh "${WORK}/releases/download/v1.0.0/install.sh" --yes --skip-checks
check "the installed version stays" grep -qx v1.1.0 "${WEIR_DIR}/VERSION"

echo
if ((failures > 0)); then
  echo "${failures} check(s) failed"
  exit 1
fi
echo "all checks passed"
