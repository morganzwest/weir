#!/usr/bin/env bash
# A real self-host install, end to end (SH3.2, SH3.3): install through the published one-liner, use
# every weirctl command, back up, restore, uninstall and come back. release.yml runs it on an x86
# and an ARM machine before a version is published.
#
# It installs Docker, writes to /opt/weir and at the end deletes it, so it runs only on a throwaway
# server (a CI runner, a new virtual machine, a container with systemd), as root:
#
#   WEIR_TEST_THROWAWAY=1 WEIR_RELEASE_URL=http://<host> bash selfhost-install-test.sh [installer options]
#
# WEIR_RELEASE_URL serves /latest/download/ and /download/<version>/ with the output of
# infra/selfhost/build-bundle.sh, whose image prefix names a registry this machine can pull from.
# UPDATE_RELEASE_URL (optional) serves a newer version: the update is then tested too.
# Default installer options: --local --yes --skip-checks.

set -Eeuo pipefail

[[ "${WEIR_TEST_THROWAWAY:-}" == 1 ]] || { echo "refusing: set WEIR_TEST_THROWAWAY=1 on a machine you can lose" >&2; exit 2; }
[[ "${EUID}" -eq 0 && ! -e /opt/weir ]] || { echo "run as root on a machine without /opt/weir" >&2; exit 2; }
: "${WEIR_RELEASE_URL:?}"
export WEIR_RELEASE_URL
(($# > 0)) || set -- --local --yes --skip-checks

LOG="$(mktemp)"
trap 'rm -f "${LOG}"' EXIT
failures=0
check() {
  local name="$1"
  shift
  if "$@" >"${LOG}" 2>&1; then printf 'ok   %s\n' "${name}"; else
    printf 'FAIL %s\n' "${name}"
    # The set-up link's token must not reach a CI log.
    tail -n 25 "${LOG}" | sed -E 's/token=[0-9a-f]+/token=(hidden)/' | sed 's/^/     /'
    failures=$((failures + 1))
  fi
}
not() { ! "$@"; }
install_weir() { curl -fsSL "${WEIR_RELEASE_URL}/latest/download/install.sh" | sh -s -- "$@"; }
sql() { (cd /opt/weir && docker compose exec -T postgres psql -U postgres -d weir -AtqX -c "$1" </dev/null); }
value() { sed -n "s/^$1=//p" /opt/weir/.env; }
containers() { docker ps --no-trunc --format '{{.ID}} {{.Names}}' | sort; }
files() { find /opt/weir -path /opt/weir/data -prune -o -type f -exec sha256sum {} + | sort; }
embed() { (cd /opt/weir && docker compose exec -T embeddings curl -fsS -H 'content-type: application/json' -d '{"inputs":["query: hello"]}' http://localhost:80/embed </dev/null); }
# Runs real JavaScript in the sandbox, from the engine, the way a code step does.
run_code() {
  # shellcheck disable=SC2016 # JavaScript, not shell
  (cd /opt/weir && docker compose exec -T engine /nodejs/bin/node -e '
    fetch(process.env.SANDBOX_URL + "/execute", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.SANDBOX_SECRET}` },
      body: JSON.stringify({
        source: "export default async ({ event }) => event.a + event.b;",
        input: { event: { a: 2, b: 40 }, steps: {}, run: {} },
      }),
    }).then(async (r) => { const t = await r.text(); console.log(r.status, t); process.exit(t.includes("\"value\":42") ? 0 : 1); });
  ' </dev/null)
}
marker() { [[ "$(sql "select to_regclass('public.selfhost_test') is not null")" == "$1" ]]; }

check "the installer succeeds" install_weir "$@"
check "it is quick to look healthy" weirctl status
check "doctor finds no problem" weirctl doctor
check "the console answers" curl -fsS "$(value WEIR_CONSOLE_URL)/health"
check "the api answers" curl -fsS "$(value WEIR_PUBLIC_API_URL)/health"
check "the database is migrated" test "$(sql 'select count(*) > 50 from pg_tables')" = t
check "the search model answers" embed
check "a code step runs in the sandbox" run_code
check "the set-up token is not in any container log" not grep -rqF "$(value WEIR_SETUP_TOKEN)" /var/lib/docker/containers --include='*-json.log'
check "Postgres is not published" not curl -s --max-time 3 telnet://127.0.0.1:5432

before="$(containers; files)"
check "running the installer again succeeds" install_weir "$@"
check "running the installer again changes nothing" test "${before}" = "$(containers; files)"

key="$(cat /opt/weir/kek/kek)"
sql 'create table selfhost_test (id int)' >/dev/null
check "backup" weirctl backup /root/weir-test-backup.tar
check "keys export" weirctl backup --keys /root/weir-test-keys.env
sql 'drop table selfhost_test' >/dev/null
check "restore" weirctl restore /root/weir-test-backup.tar --yes
check "restore brings the data back" marker t
check "weir_app still cannot bypass row-level security" test "$(sql "select rolbypassrls or rolsuper from pg_roles where rolname = 'weir_app'")" = f
check "doctor after restore" weirctl doctor

check "uninstall" weirctl uninstall --yes
check "uninstall removes the containers" test -z "$(docker ps -aq --filter label=com.docker.compose.project=weir)"
check "uninstall keeps the data" test -s /opt/weir/kek/kek -a -d /opt/weir/data/postgres/pgdata
check "installing again works" install_weir "$@"
check "installing again finds the data" marker t
check "installing again keeps the key" test "${key}" = "$(cat /opt/weir/kek/kek)"

if [[ -n "${UPDATE_RELEASE_URL:-}" ]]; then
  old="$(cat /opt/weir/VERSION)"
  check "update" env WEIR_RELEASE_URL="${UPDATE_RELEASE_URL}" weirctl update --yes
  check "update changes the version" test "${old}" != "$(cat /opt/weir/VERSION)"
  check "update keeps the data" marker t
  check "doctor after update" weirctl doctor
fi

# A clean server with nothing but the backup and the keys file.
name="$(value WEIR_DOMAIN)"
check "uninstall --delete-data" weirctl uninstall --delete-data --confirm "${name:-localhost}"
check "nothing is left" test ! -e /opt/weir -a ! -e /usr/local/bin/weirctl -a -z "$(docker volume ls -q --filter label=com.docker.compose.project=weir)"
check "a fresh install after deleting" install_weir "$@"
check "it has a new key" test "${key}" != "$(cat /opt/weir/kek/kek)"
check "the backup alone is refused" not weirctl restore /root/weir-test-backup.tar --yes
check "the backup restores with its keys" weirctl restore /root/weir-test-backup.tar --keys /root/weir-test-keys.env --yes
check "the data moved" marker t
check "the key moved" test "${key}" = "$(cat /opt/weir/kek/kek)"
check "doctor on the restored server" weirctl doctor
weirctl uninstall --delete-data --confirm "${name:-localhost}" >/dev/null 2>&1 || true
rm -f /root/weir-test-backup.tar /root/weir-test-keys.env

echo
if ((failures > 0)); then
  echo "${failures} check(s) failed"
  exit 1
fi
echo "all checks passed on $(sed -n 's/^PRETTY_NAME=//p' /etc/os-release) $(uname -m)"
