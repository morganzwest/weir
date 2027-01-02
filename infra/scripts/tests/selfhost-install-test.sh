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
# Off-server copies go to a real S3-compatible store and a real SFTP server, both in containers beside
# Weir, so the machine needs Docker Hub and the Alpine package servers too.
# UPDATE_RELEASE_URL (optional) serves a newer version. The version at WEIR_RELEASE_URL is then installed
# and updated first, and everything else is checked on the updated install: the older version need not
# have what is checked here.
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
# The console and the engine can read how the backups went. $1 is a condition on the status, s.
apps_are_told() {
  local app
  for app in web engine; do
    (cd /opt/weir && docker compose exec -T "${app}" /nodejs/bin/node -e "
      const s = JSON.parse(require('fs').readFileSync(process.env.WEIR_BACKUP_STATUS_FILE, 'utf8'));
      console.log(JSON.stringify(s)); process.exit($1 ? 0 : 1)" </dev/null) || return 1
  done
}
# Versity Gateway (Apache-2.0), an S3-compatible store that keeps each object as a file.
STORE_IMAGE=versity/versitygw@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158
start_stores() {
  bridge="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
  docker run --detach --quiet --name weir-test-s3 --publish "${bridge}:7070:7070" \
    --env ROOT_ACCESS_KEY=test-access --env ROOT_SECRET_KEY=test-secret/key+1 --entrypoint sh "${STORE_IMAGE}" \
    -c 'mkdir -p /store/weir-test && exec versitygw posix /store'
  docker run --detach --quiet --name weir-test-sftp --publish "${bridge}:2222:22" alpine:3.22 sh -c '
    apk add -q openssh && ssh-keygen -A && adduser -D backup && echo "backup:$(head -c 24 /dev/urandom | base64)" | chpasswd &&
    install -d -m 0700 -o backup /home/backup/.ssh && exec /usr/sbin/sshd -D -e'
  curl -s --retry 20 --retry-delay 1 --retry-connrefused -o /dev/null "http://${bridge}:7070/"
  for _ in $(seq 60); do docker exec weir-test-sftp pgrep sshd >/dev/null && return 0; sleep 1; done
  return 1
}
connect_s3() {
  BACKUP_S3_ENDPOINT="http://${bridge}:7070" BACKUP_S3_BUCKET=weir-test BACKUP_S3_ACCESS_KEY=test-access \
    BACKUP_S3_SECRET_KEY="${1:-test-secret/key+1}" weirctl backup connect --yes
}
connect_sftp() {
  BACKUP_SFTP_HOST="${bridge}" BACKUP_SFTP_PORT=2222 BACKUP_SFTP_USER=backup \
    BACKUP_SFTP_FINGERPRINT="$(docker exec weir-test-sftp ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print $2}')" \
    weirctl backup connect --yes
}
allow_ssh_key() {
  sed -n 's/^  \(ssh-ed25519 .*\)$/\1/p' "${LOG}" | docker exec -i weir-test-sftp sh -c 'cat >/home/backup/.ssh/authorized_keys && chown backup /home/backup/.ssh/authorized_keys'
}
restore_s3() {
  BACKUP_S3_ACCESS_KEY=test-access BACKUP_S3_SECRET_KEY=test-secret/key+1 weirctl restore --remote --yes "$@"
}
# What a server leaves in the storage when it is lost while it checks or cleans up: an exclusive lock.
locks=/store/weir-test/weir/locks
leave_a_lock() {
  (cd /opt/weir && docker compose --profile backup run --detach --name weir-test-lock --entrypoint restic restic \
    --no-cache --limit-download 1 check --read-data) || return 1
  for _ in $(seq 30); do [[ -z "$(docker exec weir-test-s3 ls "${locks}")" ]] || break; sleep 1; done
  docker kill weir-test-lock && docker rm --force weir-test-lock && docker exec weir-test-s3 ls "${locks}" | grep .
}
refused_for_lock() { local said; if said="$(weirctl backup 2>&1)"; then return 1; fi; printf '%s\n' "${said}"; grep -q '30 minutes' <<<"${said}"; }
copies() { weirctl backup list | grep -c UTC; }
marker() { [[ "$(sql "select to_regclass('public.selfhost_test') is not null")" == "$1" ]]; }

check "the installer succeeds" install_weir "$@"
if [[ -n "${UPDATE_RELEASE_URL:-}" ]]; then
  old="$(cat /opt/weir/VERSION)"
  old_key="$(cat /opt/weir/kek/kek)"
  sql 'create table selfhost_test (id int)' >/dev/null
  check "backup before the update" weirctl backup /root/weir-test-old-backup.tar
  export WEIR_RELEASE_URL="${UPDATE_RELEASE_URL}"
  check "update" weirctl update --yes
  check "update changes the version" test "${old}" != "$(cat /opt/weir/VERSION)"
  check "update keeps the data" marker t
  check "update keeps the key" test "${old_key}" = "$(cat /opt/weir/kek/kek)"
  sql 'drop table selfhost_test' >/dev/null
  check "a backup of the version before restores" weirctl restore /root/weir-test-old-backup.tar --yes
  check "it brings the data back" marker t
  sql 'drop table selfhost_test' >/dev/null
  rm -f /root/weir-test-old-backup.tar
fi
check "it is quick to look healthy" weirctl status
check "doctor finds no problem" weirctl doctor
check "the console and the engine know there is no backup yet" apps_are_told 's.nightly && s.local.since && !s.local.okAt'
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
# An alert that is still waiting to be sent, so the restore below has something to cancel.
sql "insert into pgboss.job (name, data, start_after) values ('notification.email', '{}', now() + interval '1 day')" >/dev/null
waiting_alerts() { sql "select count(*) from pgboss.job where name = 'notification.email' and state < 'completed'"; }
check "backup" weirctl backup /root/weir-test-backup.tar
check "keys export" weirctl backup --keys /root/weir-test-keys.env
sql 'drop table selfhost_test' >/dev/null
check "restore" weirctl restore /root/weir-test-backup.tar --yes
check "restore brings the data back" marker t
check "restore does not run what was unfinished" test "$(waiting_alerts)" = 0
check "weir_app still cannot bypass row-level security" test "$(sql "select rolbypassrls or rolsuper from pg_roles where rolname = 'weir_app'")" = f
check "doctor after restore" weirctl doctor

check "the nightly timer is on" systemctl is-active --quiet weir-backup.timer
check "a nightly backup runs from systemd" systemctl start weir-backup.service
check "it leaves a backup" test "$(find /opt/weir/backups -name 'weir-*-nightly.tar' | wc -l)" = 1
start_stores >/dev/null
refused_with_reason() { local said; if said="$(connect_s3 wrong-secret 2>&1)"; then return 1; fi; printf '%s\n' "${said}"; grep -q signature <<<"${said}"; }
check "a wrong secret key is not connected, and it says why" refused_with_reason
check "connecting S3 storage" connect_s3
check "the store holds nothing readable" not docker exec weir-test-s3 grep -rqaE 'PGDMP|WEIR_VERSION|selfhost_test' /store
sql 'insert into selfhost_test values (42)' >/dev/null
check "a nightly backup is copied to the storage" systemctl start weir-backup.service
check "the storage lists both copies" test "$(copies)" = 2
check "keys export with storage" weirctl backup --keys /root/weir-test-s3-keys.env
check "doctor with storage" weirctl doctor
check "no storage secret in the journal" not grep -qF -e test-secret -e "$(value WEIR_BACKUP_PASSWORD)" <(journalctl -u weir-backup --no-pager)
check "a server that is lost during a check leaves a lock" leave_a_lock
check "the copies are listed all the same" test "$(copies)" = 2
check "and restored all the same" weirctl restore --remote --yes
check "a new copy waits for the lock to clear, and says so" refused_for_lock
docker exec weir-test-s3 sh -c "rm ${locks}/*"
docker stop weir-test-s3 >/dev/null
check "a store that is down does not stop the backup here" not env WEIR_COPY_LIMIT_S=20 weirctl nightly-backup
check "the backup here is made all the same" test "$(find /opt/weir/backups -name 'weir-*-nightly.tar' | wc -l)" = 3
check "doctor reports it" not weirctl doctor
check "the console and the engine are told" apps_are_told 's.offServer.failedAt && !s.local.failedAt'
docker start weir-test-s3 >/dev/null
check "the next backup clears it" weirctl backup
check "doctor is content again" weirctl doctor
check "the console and the engine are told that it works" apps_are_told 's.offServer.okAt && !s.offServer.failedAt'

check "SFTP shows its key and is refused until it is allowed" not connect_sftp
allow_ssh_key
check "connecting an SFTP server" connect_sftp
check "only the SSH key that was checked is trusted" test "$(cut -d ' ' -f 2 /opt/weir/storage/known_hosts)" = ssh-ed25519
check "restoring from the SFTP server" weirctl restore --remote --yes
check "disconnecting" weirctl backup disconnect --yes

check "uninstall" weirctl uninstall --yes
check "uninstall removes the timer" test ! -e /etc/systemd/system/weir-backup.timer
check "uninstall removes the containers" test -z "$(docker ps -aq --filter label=com.docker.compose.project=weir)"
check "uninstall keeps the data" test -s /opt/weir/kek/kek -a -d /opt/weir/data/postgres/pgdata
check "installing again works" install_weir "$@"
check "installing again finds the data" marker t
check "installing again keeps the key" test "${key}" = "$(cat /opt/weir/kek/kek)"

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

# The test that matters most: the server is gone, and there is only the storage and the keys file.
check "uninstall --delete-data again" weirctl uninstall --delete-data --confirm "${name:-localhost}"
check "a blank server" install_weir "$@"
check "the storage alone is not enough" not restore_s3
check "a blank server restores from the storage" restore_s3 --keys /root/weir-test-s3-keys.env
check "the newest data is back" test "$(sql 'select id from selfhost_test')" = 42
check "with its key" test "${key}" = "$(cat /opt/weir/kek/kek)"
check "doctor on the server restored from the storage" weirctl doctor
check "it can go on with the same storage" connect_s3
weirctl uninstall --delete-data --confirm "${name:-localhost}" >/dev/null 2>&1 || true
rm -f /root/weir-test-backup.tar /root/weir-test-keys.env /root/weir-test-s3-keys.env
docker rm --force weir-test-s3 weir-test-sftp >/dev/null 2>&1 || true

echo
if ((failures > 0)); then
  echo "${failures} check(s) failed"
  exit 1
fi
echo "all checks passed on $(sed -n 's/^PRETTY_NAME=//p' /etc/os-release) $(uname -m)"
