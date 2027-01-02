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
# the pretend stack is ${WEIR_DIR}.state: "up" when it runs. At a command that holds the text CUT_AT the
# power fails for everything in the caller's process group; at HOLD_AT it waits for ${WORK}/go.
args=" $* "
case "${args}" in
  *" compose version "*) echo "${COMPOSE_VERSION:-2.40.0}"; exit ;;
  *" run "*" restic "*) ;; # restic has a `config` of its own
  *" compose "*" config "* | *" compose config "*) exec "${REAL_DOCKER}" "$@" ;;
esac
env_file="${WEIR_DIR}/.env"
[[ "${args}" != *" --env-file "* ]] || { env_file="${args#* --env-file }"; env_file="${env_file%% *}"; }
tag="$(sed -n 's/^TAG=//p' "${env_file}" 2>/dev/null | tail -n 1)"
printf 'docker %s [TAG=%s]\n' "$*" "${tag}" >>"${CALLS}"
[[ -z "${CUT_AT:-}" || "${args}" != *"${CUT_AT}"* ]] || kill -KILL 0
if [[ -n "${HOLD_AT:-}" && "${args}" == *"${HOLD_AT}"* ]]; then
  touch "${WORK}/held"
  for ((i = 0; i < 300; i++)); do [[ ! -e "${WORK}/go" ]] || break; /bin/sleep 0.1; done
fi
state="${WEIR_DIR}.state"
case "${args}" in
  *" info "*) ;;
  *" version "*) echo 29.0.0 ;;
  *" run --rm -T migrate "*) [[ "${FAIL_MIGRATE:-}" != "${tag}" ]] ;;
  *" dist/cancel-unfinished.js "*) [[ "${FAIL_CANCEL:-}" != true ]] ;;
  *" up "*" postgres "*) mkdir -p "${WEIR_DIR}/data/postgres/pgdata" ;;
  *" up "*) [[ "${FAIL_UP:-}" != "${tag}" ]] && echo up >"${state}" ;;
  *" down "* | *" stop "* | *" rm --stop --force caddy "*) rm -f "${state}" ;;
  *" run "*" restic "*) exec "${WORK}/stubs/fake-restic" "$@" ;;
  *" pg_dump "*) [[ -z "${DUMP_MB:-}" ]] || exec head -c "${DUMP_MB}M" /dev/zero
    [[ "${FAIL_DUMP:-}" != true ]] && echo "${DUMP:-dump of ${tag}}" ;;
  *" psql "*" -c select 1 "*) [[ "${DATABASE_DOWN:-}" != true ]] ;;
  *" pg_restore --file=/dev/null"*) cat >/dev/null; [[ "${FAIL_READBACK:-}" != true ]] ;;
  *" pg_restore "*) cat >/dev/null ;;
  *"exists (select 1 from organisations)"*) echo "${HAS_ORGANISATION:-f}" ;;
  *"to_regclass"*) echo t ;;
  *"from agent_turns"*) echo "${UNFINISHED_WORK:-0|0|0|0}" ;;
  *" ps "*"{{.Service}} {{.State}}"*)
    [[ ! -f "${state}" ]] || for s in caddy web api engine embeddings sandbox postgres; do echo "${s} running healthy"; done ;;
  *" ps -aq "*) [[ ! -f "${state}" ]] || echo "container-of-${!#}" ;;
  *" inspect "*) echo "running healthy 0 false" ;;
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
cat >"${WORK}/stubs/fake-restic" <<'STUB'
#!/usr/bin/env bash
# Pretends to be restic and the storage behind it, which is a directory for each address. Answers with
# restic's own exit codes: 10 there is no repository, 11 it is locked, 12 the password is wrong. The file
# "lock" is a lock that a dead run left behind: restic removes it only on request, and only an old one.
args=" $* "
setting() { sed -n "s/^$1='\(.*\)'$/\1/p" "${WEIR_STORAGE_FILE}"; }
store="${WORK}/store/$(setting RESTIC_REPOSITORY | tr -c 'a-z0-9\n' _)"
mount="$(sed -n 's/.* -v \([^ ]*\):\/weir:ro .*/\1/p' <<<"${args}")"
case "${args}" in
  *"ssh-keygen -q"*) echo "PRIVATE KEY"; exit ;;
  *" ssh-keygen restic -y "*) echo "ssh-ed25519 AAAApublic weir-backup"; exit ;;
  *" ssh-keyscan "*) printf '# comment\nnas.test ssh-rsa AAAAother\nnas.test ssh-ed25519 AAAAhost\n'; exit ;;
  *"ssh-keygen -lf"*) exec sh -c "${@: -3:1}" sh "${!#}" ;;
esac
args=" ${args##* restic } " # only what restic itself is given
if [[ "${STORAGE_DOWN:-}" == true ]]; then
  printf '%s\n' "Stat(<config/>) returned error, retrying after 1.3s: Stat: no such host" "Fatal: context canceled" >&2
  exit 130
fi
[[ "${args}" == *" init "* || -f "${store}/password" ]] || exit 10
[[ "${args}" == *" init "* || "$(cat "${store}/password")" == "$(setting RESTIC_PASSWORD)" ]] || exit 12
if [[ "${args}" == *" unlock "* ]]; then [[ "$(cat "${store}/lock" 2>/dev/null)" != old ]] || rm "${store}/lock"; exit; fi
if [[ -e "${store}/lock" && "${args}" != *" init "* && "${args}" != *" --no-lock "* ]]; then
  echo "unable to create lock in backend: repository is already locked by PID 1 on 0a1b2c3d4e5f" >&2
  exit 11
fi
case "${args}" in
  *" init "*) mkdir -p "${store}/copies"; setting RESTIC_PASSWORD >"${store}/password" ;;
  *" backup "*" connection-test "*) cp "${mount}/connection-test" "${store}/test" ;;
  *" backup "*)
    [[ "${FAIL_COPY:-}" != true ]] || exit 1
    id="$(printf 'abcd%04x' "$(find "${store}/copies" -mindepth 1 -maxdepth 1 | wc -l)")"
    cp -R "${mount}" "${store}/copies/${id}" ;;
  *" dump --tag connection-test "*) if [[ "${NO_READ:-}" == true ]]; then echo other; else cat "${store}/test"; fi ;;
  *" dump "*) id="$(sed 's/.* dump \([0-9a-f]*\) .*/\1/' <<<"${args}")"; cat "${store}/copies/${id}/${!##/weir/}" ;;
  *" forget "*" connection-test "*) [[ "${NO_DELETE:-}" != true ]] || { echo "Fatal: access denied" >&2; exit 1; }; rm "${store}/test" ;;
  *" forget "*) [[ "${FAIL_CLEANUP:-}" != true ]] ;;
  *" snapshots --json --tag connection-test "*) if [[ -e "${store}/test" ]]; then echo '[{}]'; else echo '[]'; fi ;;
  *" snapshots "*) for id in $(ls -r "${store}/copies"); do printf '%s\t2026-01-02 02:15\tweir\tv1.0.0\n' "${id}"; done ;;
  *" check "*) [[ "${FAIL_CHECK:-}" != true ]] ;;
esac
STUB
cat >"${WORK}/stubs/systemctl" <<'STUB'
#!/usr/bin/env bash
# The timer's state is the file ${WEIR_SYSTEMD_DIR}/on.
printf 'systemctl %s\n' "$*" >>"${CALLS}"
case " $* " in
  *" enable "*) touch "${WEIR_SYSTEMD_DIR}/on" ;;
  *" disable "*) rm -f "${WEIR_SYSTEMD_DIR}/on" ;;
  *" is-active "*) [[ -e "${WEIR_SYSTEMD_DIR}/on" ]] ;;
esac
STUB
cat >"${WORK}/stubs/getent" <<'STUB'
#!/usr/bin/env bash
[[ -n "${DNS_ANSWER:-}" ]] && printf '%s STREAM %s\n' "${DNS_ANSWER}" "$2"
STUB
cat >"${WORK}/stubs/ssh-keygen" <<'STUB'
#!/bin/sh
read -r key
case "${key}" in *AAAAhost) echo "256 SHA256:expected nas.test (ED25519)" ;; *) echo "3072 SHA256:unexpected nas.test (RSA)" ;; esac
STUB
REAL_DF="$(command -v df)"
export REAL_DF
cat >"${WORK}/stubs/df" <<'STUB'
#!/usr/bin/env bash
# The real answer, unless FREE_MB says how much room there is.
[[ -n "${FREE_MB:-}" ]] || exec "${REAL_DF}" "$@"
printf 'Filesystem Blocks Used Available\nfake 0 0 %s\n' "$((FREE_MB * 1024))"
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
  export WEIR_SYSTEMD_DIR="${WORK}/systemd-$1" WEIR_SYSTEMD_RUN="${WORK}" WEIR_DISK_RESERVE_MB=1
  mkdir -p "${WEIR_SYSTEMD_DIR}"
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
hardening='.services | del(."otel-collector", .walg, .postgres) | map_values({cap_add, cap_drop, security_opt, read_only, user, privileged, init, tmpfs, networks: (.networks | keys)})'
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
: >"${CALLS}"
FREE_MB=1 expect_error "a restore without room to save the current data says so" "not enough free disk space" weirctl restore "${backup}" --yes
check "and does not stop Weir for it" not called " stop "
FAIL_DUMP=true expect_error "a restore says why the current data could not be saved" "could not back up the current data (the database could not be saved)" weirctl restore "${backup}" --yes
mkdir -p "${WEIR_DIR}/backups/.restore.cutoff"
expect_ok "restore succeeds" weirctl restore "${backup}" --yes
check "restore saves the current data first" test -n "$(find "${WEIR_DIR}/backups" -name '*before-restore.tar')"
check "what a restore that was cut off left behind is removed" test ! -e "${WEIR_DIR}/backups/.restore.cutoff"
check "a backup with nothing unfinished still starts the schedules from now" called cancel-unfinished
check "and does not say that work was cancelled" not output_has "was cancelled"
: >"${CALLS}"
expect_ok "a restore that continues, with nothing unfinished" weirctl restore "${backup}" --yes --unfinished continue
check "leaves the schedules where they were" not called cancel-unfinished

# Runs, agent turns, approvals and messages that the backup caught half way.
line_of() { grep -n -- "$1" "${CALLS}" | head -n 1 | cut -d: -f1; }
in_order() { [[ -n "$(line_of "$1")" && -n "$(line_of "$2")" && "$(line_of "$1")" -lt "$(line_of "$2")" ]]; }
export UNFINISHED_WORK='3|2|1|4'
: >"${CALLS}"
expect_ok "a restore with unfinished work" weirctl restore "${backup}" --yes
check "it says how much was unfinished" output_has "flow runs: 3, agent turns: 2, approvals: 1, messages and alerts to send: 4"
check "without an answer it is cancelled" output_has "was cancelled"
check "after the migrations" in_order ' migrate ' cancel-unfinished
check "and before Weir starts" in_order cancel-unfinished 'up -d --remove-orphans'
check "the engine cannot start in between" in_order 'rm --stop --force engine' 'rename to weir_replaced'
: >"${CALLS}"
expect_ok "a restore that continues unfinished work" weirctl restore "${backup}" --yes --unfinished continue
check "it cancels nothing" not called cancel-unfinished
check "and says so" output_has "was unfinished in the backup continues"
expect_error "another answer is refused" "needs cancel or continue" weirctl restore "${backup}" --yes --unfinished maybe
: >"${CALLS}"
FAIL_CANCEL=true expect_error "a restore that cannot cancel the work is undone" "nothing was restored" weirctl restore "${backup}" --yes
check "and puts the previous data back" called "alter database weir_replaced rename to weir"
# The question itself, on a terminal of its own.
answer() { printf '%s\n' "$@" | script -qec "bash '${WEIR_DIR}/weirctl' restore '${backup}'" /dev/null; }
: >"${CALLS}"
expect_ok "a person can let it continue" answer restore continue
check "then nothing is cancelled" not called cancel-unfinished
: >"${CALLS}"
expect_ok "a person who presses Enter" answer restore ''
check "cancels it" called cancel-unfinished
unset UNFINISHED_WORK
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

# --- Nightly backups ------------------------------------------------------------------------------

state() { sed -n "s/^$1=//p" "${WEIR_DIR}/backups/state.env"; }
age_state() { sed -i "s/^$1=.*/$1=$(($(date +%s) - $2 * 3600))/" "${WEIR_DIR}/backups/state.env"; }
nightly_files() { find "${WEIR_DIR}/backups" -name 'weir-*-nightly.tar' | sort; }
reported() { jq -r "$1" "${WEIR_DIR}/status/backups.json"; } # what the console and the engine are told
leftovers() { find "${WEIR_DIR}/backups" -mindepth 1 -name '.*' | grep .; }

new_host nightly
install_weir --local >/dev/null 2>&1
check "installing turns nightly backups on" called "systemctl enable --quiet --now weir-backup.timer"
check "the timer runs weirctl" grep -qx "ExecStart=${WEIR_DIR}/weirctl nightly-backup" "${WEIR_SYSTEMD_DIR}/weir-backup.service"
check "a missed night is made up" grep -qx "Persistent=true" "${WEIR_SYSTEMD_DIR}/weir-backup.timer"
check "the apps can read the backup status, and nobody else" test "$(stat -c '%a %u:%g' "${WEIR_DIR}/status/backups.json") $(stat -c '%u:%g' "${WEIR_DIR}/status")" = "640 0:65532 0:65532"
check "a new install reports no backup and no failure" test "$(reported '[.format, .nightly, .local.okAt, .local.failedAt, .offServer, (.local.since | type)] | tostring')" = '[1,true,null,null,null,"number"]'
expect_ok "a new install has nothing to complain about" weirctl doctor
check "doctor says backups are only on this server" output_has "backups are only on this server"
expect_ok "a backup by hand" weirctl backup
by_hand="$(find "${WEIR_DIR}/backups" -name 'weir-*.tar')"
touch "${WEIR_DIR}/backups/weir-20200101T000000Z-v0.9.0-before-update.tar"
for day in 1 2 3 4 5 6 7 8 9; do touch "${WEIR_DIR}/backups/weir-2020010${day}T021500Z-v1.0.0-nightly.tar"; done
FAIL_DUMP=true expect_error "a failed nightly backup says so" "not every backup was made" weirctl nightly-backup
check "the failure is reported to the console" test "$(reported '[(.local.failedAt | type), .local.reason] | tostring')" = '["number","the database could not be saved"]'
sed -i 's/^LOCAL_FAILED_AT=.*/LOCAL_FAILED_AT=1000/' "${WEIR_DIR}/backups/state.env"
check "a failed backup cleans nothing up" test "$(nightly_files | wc -l)" = 9
expect_error "doctor reports the failure" "the last backup failed: the database could not be saved" weirctl doctor
expect_ok "status still works" weirctl status
check "status reports the failure" output_has "the last backup failed"
mv "${WEIR_DIR}.state" "${WORK}/state-kept"
expect_error "status says when not everything is running" "Not everything is running" weirctl status
check "status then still reports the failed backup" output_has "the last backup failed"
mv "${WORK}/state-kept" "${WEIR_DIR}.state"
FAIL_READBACK=true expect_error "a backup that cannot be read back is a failure" "not every backup was made" weirctl nightly-backup
check "it is not kept, and nothing is cleaned up for it" test "$(nightly_files | wc -l)" = 9
FREE_MB=3 DUMP_MB=8 expect_error "a backup stops before the disk is full" "not enough free disk space" weirctl nightly-backup
check "the part that was written is removed" not leftovers
WEIR_DISK_RESERVE_MB=999999999 expect_error "a backup never fills the disk" "not enough free disk space" weirctl nightly-backup
DATABASE_DOWN=true expect_error "a database that is down is reported" "the database did not answer" weirctl nightly-backup
check "a failure that goes on keeps its first day" test "$(reported '[.local.failedAt, .local.reason] | tostring')" = '[1000,"the database did not answer"]'
expect_ok "a nightly backup succeeds" weirctl nightly-backup
check "success is reported to the console" test "$(reported '[(.local.okAt | type), .local.failedAt, .local.reason] | tostring')" = '["number",null,null]'
check "the newest seven nightly backups are kept" test "$(nightly_files | wc -l) $(nightly_files | head -1 | grep -c 20200104)" = "7 1"
check "other backups are never cleaned up" test -f "${by_hand}" -a -f "${WEIR_DIR}/backups/weir-20200101T000000Z-v0.9.0-before-update.tar"
check "no half-made files are left" not leftovers
expect_ok "doctor is content again" weirctl doctor
check "doctor shows the room that backups take which are never removed" output_has "2 backups made by hand, or before an update or a restore"
flock "${WEIR_LOCK_FILE}" /bin/sleep 2 &
WEIR_LOCK_WAIT_S=20 expect_ok "the nightly backup waits for another command" weirctl nightly-backup
wait
flock "${WEIR_LOCK_FILE}" /bin/sleep 4 &
/bin/sleep 0.5
WEIR_LOCK_WAIT_S=1 expect_error "a command that never ends costs a backup, and it says so" "another weirctl command is still running" weirctl nightly-backup
check "the console is told why there is no backup" test "$(reported .local.reason)" = "another weirctl command was still running"
wait
printf 'LOCAL_ERROR=it did not finish\n' >>"${WEIR_DIR}/backups/state.env"
expect_error "doctor reports a backup that was cut off" "the last backup failed: it did not finish" weirctl doctor
check "the console is told that it was cut off" test "$(reported '[(.local.failedAt | type), .local.reason] | tostring')" = '["number","it did not finish"]'
expect_ok "the next backup clears it" weirctl nightly-backup
age_state LOCAL_OK_AT 30
age_state NIGHTLY_SINCE 300
expect_error "doctor notices that backups stopped" "no backup has been made for 30 hours" weirctl doctor
rm "${WEIR_SYSTEMD_DIR}/on"
expect_ok "turning the timer off is respected" weirctl doctor
check "doctor says that it is off" output_has "nightly backups are off"
check "the console is told that it is off" test "$(reported .nightly)" = false
WEIR_SYSTEMD_RUN=/nowhere expect_error "without systemd, doctor gives the cron line" "15 2 * * * ${WEIR_DIR}/weirctl nightly-backup" weirctl doctor

# --- Off-server copies ----------------------------------------------------------------------------

export BACKUP_S3_ENDPOINT=https://s3.test BACKUP_S3_BUCKET=my-backups BACKUP_S3_ACCESS_KEY=access-key-1 BACKUP_S3_SECRET_KEY='secret/key+1'
connected() { test -f "${WEIR_DIR}/storage/storage.env"; }
new_host s3
install_weir --local >/dev/null 2>&1
printf "HUBSPOT_CLIENT_SECRET='not-in-a-backup'\n" >>"${WEIR_DIR}/app.env"
check "nothing is downloaded for backups until storage is connected" not called restic
expect_error "there is nothing to list yet" "no storage is connected" weirctl backup list
STORAGE_DOWN=true expect_error "storage that does not answer is not connected" "cannot use it: Stat: no such host" weirctl backup connect
NO_READ=true expect_error "storage that cannot be read is not connected" "cannot read back" weirctl backup connect
NO_DELETE=true expect_error "storage that cannot delete is not connected" "cannot delete there" weirctl backup connect
check "a refused connection leaves nothing behind" not eval 'connected || leftovers'
mkdir -p "${WEIR_DIR}/backups/.connect.cutoff"
# shellcheck disable=SC2016 # must not expand
BACKUP_S3_ENDPOINT='https://s3.test/$(id)' expect_error "a strange address is refused" "must look like" weirctl backup connect
BACKUP_S3_FOLDER=../other expect_error "a strange folder is refused" "folder is not valid" weirctl backup connect
BACKUP_S3_SECRET_KEY="a'b" expect_error "a strange secret is refused" "not valid" weirctl backup connect
DUMP="the data" expect_ok "connecting storage" weirctl backup connect
check "it makes the first copy" grep -rqx "the data" "${WORK}/store"
check "what a connection that was cut off left behind is removed" not leftovers
check "it says to save the keys" output_has "weirctl backup --keys"
check "the console is told where the copies go" test "$(reported '[.offServer.storage, (.offServer.okAt | type), .offServer.failedAt] | tostring')" = '["bucket my-backups at s3.test","number",null]'
check "the storage settings are private" test "$(stat -c '%a' "${WEIR_DIR}/storage/storage.env") $(stat -c '%a' "${WEIR_DIR}/storage")" = "600 700"
password="$(value WEIR_BACKUP_PASSWORD)"
check "no storage secret is printed or put on a command line" not grep -qF -e 'secret/key+1' -e "${password}" "${CALLS}" "${WORK}/out.log"
check "a copy holds no key" not grep -rqF -e "$(cat "${WEIR_DIR}/kek/kek")" -e "$(value BETTER_AUTH_SECRET)" -e not-in-a-backup "${WORK}/store"
check "a copy names the settings it leaves out" grep -rq "^APP_SETTINGS=.*HUBSPOT_CLIENT_SECRET" "${WORK}/store"
model="$(cd "${WEIR_DIR}" && WEIR_STORAGE_FILE="${WEIR_DIR}/storage/storage.env" "${REAL_DOCKER}" compose --profile backup config --format json)"
check "the restic container reads the secrets as they were typed" test "$(jq -r '.services.restic.environment.AWS_SECRET_ACCESS_KEY' <<<"${model}")" = 'secret/key+1'
check "the restic container cannot reach Postgres" test "$(jq -c '.services.restic.networks | keys' <<<"${model}")" = '["egress"]'
check "the restic container is locked down" test "$(jq -c '.services.restic | [.read_only, .cap_drop, .security_opt, .privileged, .ports]' <<<"${model}")" = '[true,["ALL"],["no-new-privileges:true"],null,null]'
check "the status holds no secret" not grep -qF -e 'secret/key+1' -e access-key-1 -e "${password}" "${WEIR_DIR}/status/backups.json"
check "only the console and the engine read the status" test "$(jq -r '[.services | to_entries[] | select(any(.value.volumes[]?; .target == "/run/weir-status" and .read_only)) | .key] | sort | join(",")' <<<"${model}")" = engine,web
check "no other service gets the storage secrets" test "$(jq -r '[.services | to_entries[] | select(.value.environment.RESTIC_PASSWORD) | .key] | join(",")' <<<"${model}")" = restic
expect_ok "doctor with storage" weirctl doctor
check "doctor asks for the keys to be saved" output_has "you have not saved this server's keys"
expect_ok "saving the keys" weirctl backup --keys "${WORK}/s3-keys.env"
check "the keys file opens the copies" grep -qx "WEIR_BACKUP_PASSWORD=${password}" "${WORK}/s3-keys.env"
check "the keys file does not hold the storage's access key" not grep -qF -e access-key-1 -e 'secret/key+1' "${WORK}/s3-keys.env"
expect_ok "doctor after saving the keys" weirctl doctor
check "doctor no longer asks" not output_has "you have not saved"
FAIL_COPY=true expect_error "a copy that fails is reported" "the off-server copy failed" weirctl nightly-backup
check "the console is told which copy failed" test "$(reported '[.local.failedAt, (.offServer.failedAt | type), .offServer.reason] | tostring')" = '[null,"number","the storage did not answer or refused the copy"]'
check "the backup on this server is still made" test "$(nightly_files | wc -l) $(state LOCAL_ERROR)" = "1 "
expect_error "doctor reports the failed copy" "the last off-server copy failed: the storage did not answer" weirctl doctor
FAIL_DUMP=true expect_error "a failed dump sends nothing" "not every backup was made" weirctl nightly-backup
DUMP="newer data" expect_ok "the next night works again" weirctl nightly-backup
check "copies are cleaned up by count" called "forget -q --host localhost --tag weir --group-by host --keep-daily 35 --prune"
check "no half-made copies are left" not leftovers
store="$(dirname "$(find "${WORK}/store" -name password)")"
echo old >"${store}/lock"
expect_ok "the copies are listed while a dead run's lock is there" weirctl backup list
check "listing removes no lock" test -e "${store}/lock"
expect_ok "the next backup removes an old lock" weirctl nightly-backup
check "the old lock is gone" test ! -e "${store}/lock"
echo new >"${store}/lock"
expect_error "a lock that is still fresh is explained" "clears after 30 minutes" weirctl nightly-backup
rm "${store}/lock"
FAIL_CLEANUP=true expect_ok "a clean-up that fails does not cost the copy" weirctl nightly-backup
expect_ok "one failed clean-up is no problem yet" weirctl doctor
age_state CLEANUP_FAILED_AT 72
FAIL_CLEANUP=true weirctl nightly-backup >/dev/null 2>&1
expect_error "doctor reports a clean-up that keeps failing" "older off-server copies could not be removed for 3 days" weirctl doctor
expect_ok "a clean-up that works" weirctl nightly-backup
expect_ok "clears it" weirctl doctor
age_state CHECKED_AT 200
FAIL_CHECK=true expect_error "damaged copies are noticed" "did not pass their weekly check" weirctl nightly-backup
expect_ok "a good check clears it" weirctl nightly-backup
age_state OFF_SERVER_OK_AT 60
age_state CONNECTED_AT 90
expect_ok "a Weir that was just installed again is given a night" weirctl doctor
age_state NIGHTLY_SINCE 90
expect_error "doctor notices that copies stopped" "no off-server copy has been made for 2 days" weirctl doctor
expect_ok "the copies are listed" weirctl backup list
expect_ok "a backup by hand is copied too" weirctl backup
check "a backup to a file of your own is not" bash -c "n=\$(find '${WORK}/store' -name database.dump | wc -l); bash '${WEIR_DIR}/weirctl' backup '${WORK}/own.tar' >/dev/null && [ \$n = \$(find '${WORK}/store' -name database.dump | wc -l) ]"

source_password="${password}" source_key="$(cat "${WEIR_DIR}/kek/kek")"
new_host s3-other
install_weir --local >/dev/null 2>&1
expect_error "another Weir's folder is not taken over" "backups made with another password" weirctl backup connect
new_host s3-blank
install_weir --local >/dev/null 2>&1
expect_error "a blank server needs the keys file" "add the keys file" weirctl restore --remote --yes
grep -v BACKUP "${WORK}/s3-keys.env" >"${WORK}/old-keys.env"
expect_error "an older keys file is explained" "holds no backup password" weirctl restore --remote --keys "${WORK}/old-keys.env" --yes
unset BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET
expect_error "an unknown copy is refused" "there is no backup '12345678'" weirctl restore --remote 12345678 --keys "${WORK}/s3-keys.env" --yes
echo old >"${store}/lock"
expect_ok "a blank server restores from the storage, also when the lost server left a lock" weirctl restore --remote --keys "${WORK}/s3-keys.env" --yes
check "it takes the encryption key and backup password" test "$(cat "${WEIR_DIR}/kek/kek") $(value WEIR_BACKUP_PASSWORD)" = "${source_key} ${source_password}"
check "it lists the settings to add again" output_has "HUBSPOT_CLIENT_SECRET"
check "it is not connected by itself" not connected
check "it keeps no storage secret" not grep -rqF 'secret/key+1' "${WEIR_DIR}"
export BACKUP_S3_ENDPOINT=https://s3.test BACKUP_S3_BUCKET=my-backups
echo new >"${store}/lock"
expect_error "a fresh lock is explained when connecting" "clears after 30 minutes" weirctl backup connect
echo old >"${store}/lock"
expect_ok "it can go on with the same storage, and removes an old lock" weirctl backup connect
check "it finds the earlier copies" output_has "found Weir backups there already"
expect_ok "disconnecting" weirctl backup disconnect --yes
check "the console is told that nothing is connected" test "$(reported .offServer)" = null
check "disconnecting forgets the secrets" not grep -rqF 'secret/key+1' "${WEIR_DIR}"
check "disconnecting keeps the copies" grep -rqx "newer data" "${WORK}/store"
expect_ok "uninstalling" weirctl uninstall --yes
check "uninstalling removes the timer" test -z "$(ls -A "${WEIR_SYSTEMD_DIR}")"
unset "${!BACKUP_S3_@}"

export BACKUP_SFTP_HOST=nas.test BACKUP_SFTP_USER=weir
new_host sftp
install_weir --local >/dev/null 2>&1
expect_error "an unknown server is not trusted by itself" "BACKUP_SFTP_FINGERPRINT" weirctl backup connect --yes
BACKUP_SFTP_FINGERPRINT=SHA256:other expect_error "a server with another fingerprint is refused" "does not have the fingerprint" weirctl backup connect
BACKUP_SFTP_FINGERPRINT=SHA256:expected expect_ok "connecting a server over SFTP" weirctl backup connect
check "it shows the public key to add" output_has "ssh-ed25519 AAAApublic"
check "its address is complete" grep -qx "RESTIC_REPOSITORY='sftp://weir@nas.test:22/weir-backups'" "${WEIR_DIR}/storage/storage.env"
check "only the key with that fingerprint is trusted, not every key the server showed" test "$(cat "${WEIR_DIR}/storage/known_hosts")" = "nas.test ssh-ed25519 AAAAhost"
check "the SSH key is private" test "$(stat -c %a "${WEIR_DIR}/storage/id_ed25519")" = 600
expect_ok "deleting everything" weirctl uninstall --delete-data --confirm localhost
check "it warns that the copies cannot be opened without the keys" output_has "can only be opened with your keys file, and you have not saved it"
check "deleting everything removes the storage secrets" test ! -e "${WEIR_DIR}"
unset "${!BACKUP_SFTP_@}"

# --- Update ---------------------------------------------------------------------------------------

new_host update
install_weir --local >/dev/null 2>&1
: >"${CALLS}"
expect_ok "update with nothing newer succeeds" weirctl update --yes
check "update with nothing newer does nothing" not called "pg_dump"
release v1.1.0
printf '# mine\n' >>"${WEIR_DIR}/app.env"
before="$(fingerprint_host | grep -v backups)"
expect_error "update asks first" "Add --yes" weirctl update
FAIL_PULL=v1.1.0 expect_error "a failed download leaves Weir running" "nothing was changed" weirctl update --yes
check "a failed download changes no file" test "$(cd "${WEIR_DIR}" && value TAG)" = v1.0.0
: >"${CALLS}"
FREE_MB=1 expect_error "an update without room for its backup says so" "not enough free disk space" weirctl update --yes
check "and does not stop Weir for it" not called " stop "
FAIL_DUMP=true expect_error "an update that cannot back up says why" "the backup failed: the database could not be saved" weirctl update --yes
: >"${CALLS}"
FAIL_MIGRATE=v1.1.0 expect_error "a failed update goes back" "is running again with its data" weirctl update --yes
check "a failed update restores the data" called "alter database weir_incoming rename to weir"
check "a failed update starts the old version" bash -c "tail -n 3 '${CALLS}' | grep -q 'up -d --remove-orphans.*TAG=v1.0.0'"
check "a failed update puts the files back" test "$(fingerprint_host | grep -v -e backups -e update.log | grep -v ' [0-9]*$')" = "$(grep -v ' [0-9]*$' <<<"${before}")"
FAIL_UP=v1.1.0 expect_error "a new version that does not start goes back" "is running again with its data" weirctl update --yes
: >"${CALLS}"
rm "${WEIR_SYSTEMD_DIR}/on"
expect_ok "update succeeds" weirctl update --yes
check "update records the version" grep -qx v1.1.0 "${WEIR_DIR}/VERSION"
check "update backs up while the apps are stopped" bash -c "s=\$(grep -n ' stop ' '${CALLS}' | head -1 | cut -d: -f1); d=\$(grep -n 'pg_dump' '${CALLS}' | head -1 | cut -d: -f1); m=\$(grep -n 'migrate ' '${CALLS}' | head -1 | cut -d: -f1); [ \"\$s\" -lt \"\$d\" ] && [ \"\$d\" -lt \"\$m\" ]"
check "update leaves a timer that was turned off alone" bash -c "! grep -q 'systemctl enable' '${CALLS}' && [ ! -e '${WEIR_SYSTEMD_DIR}/on' ]"
check "update tells the console that it is off" test "$(reported .nightly)" = false
check "update keeps app.env" grep -qx '# mine' "${WEIR_DIR}/app.env"
expect_error "update never goes to an older version" "is older than the installed" weirctl update --version v1.0.0 --yes
expect_ok "the installer on an older release changes nothing" sh "${WORK}/releases/download/v1.0.0/install.sh" --yes --skip-checks
check "the installed version stays" grep -qx v1.1.0 "${WEIR_DIR}/VERSION"

# --- An update that is cut off --------------------------------------------------------------------

# cut_off <text of a docker command> <weirctl arguments...>: the power fails at that command. In a process
# group of its own, so that it does not take this script with it.
cut_off() { CUT_AT="$1" setsid bash "${WEIR_DIR}/weirctl" "${@:2}" >"${WORK}/out.log" 2>&1; }
runs_version() { [[ "$(cat "${WEIR_DIR}/VERSION") $(value TAG)" == "$1 $1" && -f "${WEIR_DIR}.state" ]]; }
nothing_left() { not leftovers && [[ ! -e "${WEIR_DIR}/.update" && -z "$(compgen -G "${WEIR_DIR}/.update-previous.*")" ]]; }
stage() { sed -n 's/^STAGE=//p' "${WEIR_DIR}/.update/record.env" 2>/dev/null; }

release v1.2.0
before="$(fingerprint_host | grep -v -e backups -e update.log)"
check "the power fails during the download" not cut_off " pull " update --yes
check "no file has changed then" test "$(fingerprint_host | grep -v -e backups -e update.log -e '\.update')" = "${before}"
expect_ok "the next command works as always" weirctl restart
check "and removes what was downloaded" nothing_left
check "the old version runs" runs_version v1.1.0

check "the power fails during the backup" not cut_off " pg_dump " update --yes
check "it was written down" test "$(stage)" = backup
check "the record and the saved settings are private" test "$(stat -c %a "${WEIR_DIR}/.update" "${WEIR_DIR}/.update/record.env" "${WEIR_DIR}/.update/previous/.env" | tr '\n' ' ')" = "700 600 600 "
expect_error "status says that the update did not finish" "an update did not finish" weirctl status
: >"${CALLS}"
expect_ok "restart goes back" weirctl restart
check "the old version runs again" runs_version v1.1.0
check "the new version was never started" not called ' up .*TAG=v1.2.0'
check "the data was left as it is" not called "alter database"
check "nothing of the attempt is left" nothing_left

: >"${CALLS}"
check "the power fails during the migration" not cut_off " migrate " update --yes
check "by then Docker cannot start the old version by itself" in_order 'rm --stop --force caddy web api engine' ' migrate '
: >"${CALLS}"
expect_ok "doctor completes the update" weirctl doctor
check "the new version runs" runs_version v1.2.0
check "the migrations ran before it started" in_order ' migrate ' ' up -d .* web'
check "nothing of the attempt is left after completing it" nothing_left

release v1.3.0
check "the power fails during another migration" not cut_off " migrate " update --yes
: >"${CALLS}"
FAIL_MIGRATE=v1.3.0 expect_ok "an update that cannot be completed is undone" weirctl restart
check "the version before it runs again" runs_version v1.2.0
check "with the data of the backup" called "alter database weir_incoming rename to weir"

check "the power fails while the new version starts" not cut_off " up -d --remove-orphans " update --yes
check "the new version can have been in use" test "$(stage)" = start
: >"${CALLS}"
FAIL_UP=v1.3.0 expect_error "then its data is never replaced" "so its data was left" weirctl restart
check "no data was replaced" not called "alter database"
FAIL_UP=v1.3.0 expect_error "doctor still looks for problems" "could not be completed or undone" weirctl doctor
expect_ok "a nightly backup completes the update first" weirctl nightly-backup
check "the new version runs after all" runs_version v1.3.0

release v1.4.0
export FAIL_MIGRATE=v1.4.0
check "the power fails while an update goes back" not cut_off " pg_restore -U postgres " update --yes
check "the data was being put back" test "$(stage)" = restore
unset FAIL_MIGRATE
: >"${CALLS}"
expect_ok "the next command goes on with that" weirctl restart
check "it ends with the old version" runs_version v1.3.0
check "and its data" called "alter database weir_incoming rename to weir"
check "and nothing is left" nothing_left

check "the power fails once more" not cut_off " pg_dump " update --yes
FAIL_MIGRATE=v1.4.0 expect_error "a second update that fails goes back too" "Weir v1.3.0 is running again with its data" weirctl update --yes
check "to the version that ran, not to half-installed files" runs_version v1.3.0

# Up to v0.2.0 weirctl kept no record, only a copy of the files it had replaced.
mkdir -p "${WEIR_DIR}/.update-previous.old/caddy"
for file in .env docker-compose.yml docker-compose.local.yml caddy/Caddyfile caddy/Caddyfile.local caddy/common.caddy weirctl; do
  cp -p "${WEIR_DIR}/${file}" "${WEIR_DIR}/.update-previous.old/${file}"
done
sed -i 's/^TAG=.*/TAG=v1.3.5/' "${WEIR_DIR}/.env"
printf '# half installed\n' >>"${WEIR_DIR}/docker-compose.yml"
FAIL_MIGRATE=v1.4.0 expect_error "an update after one that an older weirctl left half done" "Weir v1.3.0 is running again" weirctl update --yes
check "goes back to the version before both" runs_version v1.3.0
check "and its files" not grep -q 'half installed' "${WEIR_DIR}/docker-compose.yml"
check "the copies of the older weirctl are removed" nothing_left

# A closed connection: a hang-up for everything that the terminal started.
rm -f "${WORK}/held" "${WORK}/go"
HOLD_AT=" pg_dump " setsid bash "${WEIR_DIR}/weirctl" update --yes >"${WORK}/out.log" 2>&1 &
terminal=$!
for ((i = 0; i < 300; i++)); do [[ ! -e "${WORK}/held" ]] || break; /bin/sleep 0.1; done
kill -HUP -- "-${terminal}"
check "a closed connection ends the command" not wait "${terminal}"
expect_error "but not the update, and a second command says so" "the update to v1.4.0 is still running" weirctl restart
expect_error "doctor says so too" "the update to v1.4.0 is still running" weirctl doctor
touch "${WORK}/go"
flock "${WEIR_LOCK_FILE}" true
check "the update finishes by itself" runs_version v1.4.0
check "its messages can be read afterwards" grep -q "Weir v1.4.0 is running" "${WEIR_DIR}/update.log"
check "and they are private" test "$(stat -c %a "${WEIR_DIR}/update.log")" = 600

release v1.5.0
check "the power fails before an uninstall" not cut_off " pg_dump " update --yes
expect_ok "uninstalling then works" weirctl uninstall --yes
check "no copy of the secrets is left" nothing_left
check "the next install knows which version the data belongs to" test "$(value TAG)" = v1.4.0

echo
if ((failures > 0)); then
  echo "${failures} check(s) failed"
  exit 1
fi
echo "all checks passed"
