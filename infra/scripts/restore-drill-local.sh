#!/usr/bin/env bash
# Local restore drill against Docker (T8.5, D-174). No cloud, no credentials.
#
# 1. Copies the dev (or gate) database into a throwaway "drill source" Postgres that archives WAL
#    with WAL-G, exactly as production does (archive_command = wal-g wal-push %p), to a filesystem
#    store in a Docker volume (WALG_FILE_PREFIX). The dev database itself is only read (pg_dump); it
#    has no archiving, so it cannot be backed up with WAL-G in place.
# 2. Takes a WAL-G base backup (wal-g backup-push), then writes a marker row AFTER the backup and
#    archives that WAL segment, so the drill proves WAL replay and not only the base backup.
# 3. Destroys the drill source (the "disaster"), starts the clock, and runs restore-drill.sh against
#    the same store: fetch, replay, promote, smoke checks (including the marker and the ledger row
#    count), RTO.
#
# Usage (repo root, dev stack running: pnpm infra:up):
#   bash infra/scripts/restore-drill-local.sh
# Environment:
#   SOURCE_CONTAINER   default weir-dev-postgres-1 (the gate stack's Postgres container works too)
#   SOURCE_DB          default weir
#   DRILL_IMAGE        default weir-postgres:16-dev (built by pnpm infra:up)
#   DRILL_RESULTS_DIR  default ${TMPDIR:-/tmp}/weir-restore-drill
#   DRILL_KEEP=1       keep every container, volume and network for inspection

set -Eeuo pipefail
export MSYS_NO_PATHCONV=1

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source_container="${SOURCE_CONTAINER:-weir-dev-postgres-1}"
source_db="${SOURCE_DB:-weir}"
image="${DRILL_IMAGE:-weir-postgres:16-dev}"
results_dir="${DRILL_RESULTS_DIR:-${TMPDIR:-/tmp}/weir-restore-drill}"
id="$(date -u +%Y%m%d%H%M%S)-$$"
network="weir-drill-${id}"
store="weir-drill-store-${id}"
drill_source="weir-drill-source-${id}"
readonly store_path=/walg-store
readonly pgdata=/var/lib/postgresql/data/pgdata

log() { printf '%s restore-drill-local %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

[[ "${source_db}" =~ ^[a-z_][a-z0-9_]*$ ]] || { echo "SOURCE_DB must be a plain identifier" >&2; exit 2; }
docker inspect "${source_container}" >/dev/null 2>&1 ||
  { echo "source container ${source_container} not found; start the dev stack (pnpm infra:up)" >&2; exit 2; }
docker image inspect "${image}" >/dev/null 2>&1 ||
  { echo "image ${image} not found; run pnpm infra:up first" >&2; exit 2; }

# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  if [[ "${DRILL_KEEP:-0}" == "1" ]]; then
    log "keeping ${drill_source}, volume ${store} and network ${network} (DRILL_KEEP=1)"
    return
  fi
  docker rm -f "${drill_source}" >/dev/null 2>&1 || true
  docker volume rm -f "${store}" >/dev/null 2>&1 || true
  docker network rm "${network}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

src_psql() {
  docker exec "${drill_source}" psql -U postgres -d "${source_db}" -v ON_ERROR_STOP=1 -AtX -c "$1"
}

walg_env=(-e "WALG_FILE_PREFIX=${store_path}" -e "PGDATA=${pgdata}" -e WALG_COMPRESSION_METHOD=brotli -e WALG_DELTA_MAX_STEPS=0)

# --- 1. Drill source with WAL archiving -----------------------------------------------------------
log "creating network ${network} and filesystem backup store ${store}"
docker network create --internal "${network}" >/dev/null
docker volume create "${store}" >/dev/null
docker run --rm -v "${store}:${store_path}" --user root --entrypoint sh "${image}" \
  -c "chown postgres:postgres '${store_path}' && chmod 0700 '${store_path}'"

# Throwaway passwords: the drill source never leaves the internal network and is destroyed below.
log "starting the drill source (archive_mode=on, archive_command=wal-g wal-push)"
docker run -d --name "${drill_source}" --network "${network}" "${walg_env[@]}" \
  -e POSTGRES_PASSWORD="drill-$$-${RANDOM}" -e POSTGRES_DB="${source_db}" \
  -e WEIR_OWNER_PASSWORD="drill-owner-${RANDOM}" -e WEIR_APP_PASSWORD="drill-app-${RANDOM}" \
  -v "${store}:${store_path}" --shm-size 256m "${image}" \
  postgres -c wal_level=replica -c archive_mode=on -c "archive_command=wal-g wal-push %p" \
  -c archive_timeout=60 >/dev/null

for _ in $(seq 1 60); do
  docker exec "${drill_source}" pg_isready -h 127.0.0.1 -U postgres -d "${source_db}" >/dev/null 2>&1 && break
  sleep 1
done
docker exec "${drill_source}" pg_isready -h 127.0.0.1 -U postgres -d "${source_db}" >/dev/null ||
  { log "drill source did not start"; docker logs --tail 30 "${drill_source}" >&2; exit 1; }

log "copying ${source_container}/${source_db} into the drill source (pg_dump | pg_restore)"
# The image's init script pre-creates the empty pgboss schema; the dump brings its own.
src_psql 'drop schema pgboss' >/dev/null
docker exec "${source_container}" pg_dump -U postgres -d "${source_db}" -Fc |
  docker exec -i "${drill_source}" pg_restore -U postgres -d "${source_db}" --exit-on-error

expected_ledger="$(src_psql 'select count(*) from public.ledger_entries')"
expected_tables="$(src_psql "select count(*) from pg_tables where schemaname = 'public'")"
log "drill source holds ${expected_tables} public tables and ${expected_ledger} ledger entries"

# --- 2. Base backup, then a change that only the WAL archive holds -------------------------------
log "taking the WAL-G base backup"
docker exec -u postgres "${drill_source}" wal-g backup-push "${pgdata}"
docker exec -u postgres "${drill_source}" wal-g backup-list >&2

marker="$(docker exec "${drill_source}" cat /proc/sys/kernel/random/uuid)"
src_psql "create schema weir_drill; create table weir_drill.marker (id uuid primary key, written_at timestamptz not null default now()); insert into weir_drill.marker (id) values ('${marker}')" >/dev/null
segment="$(src_psql 'select pg_walfile_name(pg_switch_wal())')"
log "marker written after the backup; waiting for WAL segment ${segment} to be archived"
for _ in $(seq 1 60); do
  archived="$(src_psql 'select coalesce(last_archived_wal, $$$$) from pg_stat_archiver')"
  [[ -n "${archived}" && ! "${archived}" < "${segment}" ]] && break
  sleep 1
done
[[ -n "${archived}" && ! "${archived}" < "${segment}" ]] || { log "WAL segment ${segment} was not archived"; exit 1; }

# --- 3. Disaster, then restore --------------------------------------------------------------------
log "destroying the drill source; the outage clock starts now"
docker rm -f "${drill_source}" >/dev/null
started_at="$(date -u +%s)"

set +e
env -u WALG_S3_PREFIX -u AWS_ENDPOINT -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY \
  DRILL_IMAGE="${image}" \
  WALG_FILE_PREFIX="${store_path}" \
  DRILL_STORE_VOLUME="${store}" \
  DRILL_NETWORK="${network}" \
  DRILL_DATABASE="${source_db}" \
  DRILL_STARTED_AT="${started_at}" \
  DRILL_RESULTS_DIR="${results_dir}" \
  DRILL_EXPECT_SQL="select exists (select 1 from weir_drill.marker where id = '${marker}') and (select count(*) from public.ledger_entries) = ${expected_ledger} and (select count(*) from pg_tables where schemaname = 'public') = ${expected_tables}" \
  bash "${REPO}/infra/scripts/restore-drill.sh"
code=$?
set -e

if ((code == 0)); then log "local restore drill PASSED"; else log "local restore drill FAILED"; fi
exit "${code}"
