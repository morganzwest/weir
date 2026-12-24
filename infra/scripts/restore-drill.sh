#!/usr/bin/env bash
# Restore drill (NFR-05, T8.5, D-174): restores the latest WAL-G base backup plus every archived WAL
# segment into a fresh Postgres container, runs smoke checks and records the RTO.
#
# Provider neutral (ADR 0002). It needs only Docker, the weir-postgres image (which carries
# WAL-G) and read access to the backup storage. It runs:
#   - on a fresh instance: the monthly AWS drill instance (infra/terraform/modules/restore-drill,
#     providers/aws/restore-drill.tf) or any host started by weir-restore-drill.timer;
#   - locally, through infra/scripts/restore-drill-local.sh (filesystem storage, no cloud).
# It never writes to the backup storage: the restored server runs with archive_mode=off, and the AWS
# drill role can only read walg/ (and write its own result under drill-results/).
#
# Steps (each timed):
#   1. fetch    wal-g backup-fetch <PGDATA> <DRILL_BACKUP_NAME> into a new Docker volume
#   2. recover  start Postgres with recovery.signal and restore_command = wal-g wal-fetch; replay
#               every archived WAL segment (or up to DRILL_RECOVERY_TARGET_TIME), then promote
#   3. smoke    extensions, migrations, tables, row level security, ledger, a weir_app login
#               that sees no tenant rows without a tenant, and DRILL_EXPECT_SQL when given
#   4. RTO      seconds from DRILL_STARTED_AT (default: script start) to a passing smoke check;
#               passes when <= DRILL_RTO_TARGET_SECONDS (default 7200, NFR-05 "RTO <= 2 h")
#   5. amcheck  optional heap and B-tree integrity check after the RTO is recorded (DRILL_AMCHECK=1)
# The result is one JSON document (counts, timings and backup names only, never row data) written to
# DRILL_RESULTS_DIR and printed as a single "restore_drill_result {...}" line. Exit 0 = pass.
#
# Environment:
#   DRILL_IMAGE                 weir-postgres image (required), e.g. <registry>/weir-postgres:16
#   WALG_S3_PREFIX | WALG_FILE_PREFIX   backup storage (one is required); other WALG_*, AWS_* are
#                               passed through to the containers by name (values never on a command line)
#   DRILL_STORE_VOLUME          Docker volume mounted at WALG_FILE_PREFIX (local drills)
#   DRILL_NETWORK               Docker network for the drill containers (default: Docker's default)
#   DRILL_BACKUP_NAME           default LATEST
#   DRILL_RECOVERY_TARGET_TIME  optional point in time, e.g. "2026-12-01 03:00:00+00"
#   DRILL_DATABASE              default weir
#   DRILL_STARTED_AT            epoch seconds the outage is counted from (default: now)
#   DRILL_RTO_TARGET_SECONDS    default 7200
#   DRILL_EXPECT_SQL            optional query that must return exactly "t"
#   DRILL_RESULTS_DIR           default ./restore-drill-results
#   DRILL_AMCHECK               1 (default) or 0
#   DRILL_KEEP                  1 keeps the restored container and volume for inspection
#   DRILL_PG_MEMORY             container memory limit (default 2g)

set -Eeuo pipefail
# Git Bash on Windows rewrites /var/... arguments to docker.exe; harmless elsewhere.
export MSYS_NO_PATHCONV=1

: "${DRILL_IMAGE:?DRILL_IMAGE is required (the weir-postgres image)}"
if [[ -z "${WALG_S3_PREFIX:-}" && -z "${WALG_FILE_PREFIX:-}" ]]; then
  echo "WALG_S3_PREFIX or WALG_FILE_PREFIX is required" >&2
  exit 2
fi

backup_name="${DRILL_BACKUP_NAME:-LATEST}"
database="${DRILL_DATABASE:-weir}"
rto_target="${DRILL_RTO_TARGET_SECONDS:-7200}"
results_dir="${DRILL_RESULTS_DIR:-./restore-drill-results}"
amcheck="${DRILL_AMCHECK:-1}"
script_started="$(date -u +%s)"
started_at="${DRILL_STARTED_AT:-${script_started}}"
drill_id="drill-$(date -u -d "@${script_started}" +%Y%m%dT%H%M%SZ)-$$"
container="weir-restore-${drill_id}"
volume="weir-restore-${drill_id}"
readonly pgdata=/var/lib/postgresql/data/pgdata

for n in "${rto_target}" "${started_at}"; do
  [[ "${n}" =~ ^[0-9]+$ ]] || { echo "DRILL_RTO_TARGET_SECONDS and DRILL_STARTED_AT must be integers" >&2; exit 2; }
done
if [[ ! "${database}" =~ ^[a-z_][a-z0-9_]*$ ]]; then
  echo "DRILL_DATABASE must be a plain identifier" >&2
  exit 2
fi

log() { printf '%s restore-drill %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
now() { date -u +%s; }

# Pass storage settings by name only, so secrets never appear in `ps` or shell history.
env_args=(-e "PGDATA=${pgdata}")
while IFS='=' read -r name _; do
  case "${name}" in
    WALG_* | AWS_*) env_args+=(-e "${name}") ;;
  esac
done < <(env)

docker_args=(--label weir.restore-drill="${drill_id}")
[[ -n "${DRILL_NETWORK:-}" ]] && docker_args+=(--network "${DRILL_NETWORK}")
mounts=(-v "${volume}:/var/lib/postgresql/data")
if [[ -n "${DRILL_STORE_VOLUME:-}" ]]; then
  [[ -n "${WALG_FILE_PREFIX:-}" ]] || { echo "DRILL_STORE_VOLUME needs WALG_FILE_PREFIX" >&2; exit 2; }
  mounts+=(-v "${DRILL_STORE_VOLUME}:${WALG_FILE_PREFIX}:ro")
fi

cleanup() {
  if [[ "${DRILL_KEEP:-0}" == "1" ]]; then
    log "keeping container ${container} and volume ${volume} (DRILL_KEEP=1)"
    return
  fi
  docker rm -f "${container}" >/dev/null 2>&1 || true
  docker volume rm -f "${volume}" >/dev/null 2>&1 || true
}
psql_drill() {
  docker exec "${container}" psql -U postgres -d "${database}" -v ON_ERROR_STOP=1 -AtX -c "$1"
}

# Result fields, filled as the drill goes; written by finish() on every exit path after this point.
status=fail
failure=""
fetch_seconds=null
recovery_seconds=null
rto_seconds=null
data_age_seconds=null
last_replayed_at=null
checks_json='{}'
amcheck_result='"skipped"'

json_str() { if [[ -z "$1" ]]; then printf 'null'; else printf '"%s"' "${1//\"/\\\"}"; fi; }

finish() {
  local code=$?
  local finished
  finished="$(now)"
  [[ "${status}" == "pass" ]] || [[ -n "${failure}" ]] || failure="exited with code ${code}"
  local rto_met=false
  if [[ "${rto_seconds}" != "null" ]] && ((rto_seconds <= rto_target)); then rto_met=true; fi
  mkdir -p "${results_dir}"
  local result
  result="$(printf '{"drill_id":"%s","status":"%s","failure":%s,"backup_name":"%s","recovery_target_time":%s,"started_at":"%s","finished_at":"%s","rto_seconds":%s,"rto_target_seconds":%s,"rto_met":%s,"fetch_seconds":%s,"recovery_seconds":%s,"last_replayed_at":%s,"data_age_seconds":%s,"checks":%s,"amcheck":%s,"image":"%s"}' \
    "${drill_id}" "${status}" "$(json_str "${failure}")" "${backup_name}" "$(json_str "${DRILL_RECOVERY_TARGET_TIME:-}")" \
    "$(date -u -d "@${started_at}" +%Y-%m-%dT%H:%M:%SZ)" "$(date -u -d "@${finished}" +%Y-%m-%dT%H:%M:%SZ)" \
    "${rto_seconds}" "${rto_target}" "${rto_met}" "${fetch_seconds}" "${recovery_seconds}" \
    "${last_replayed_at}" "${data_age_seconds}" "${checks_json}" "${amcheck_result}" "${DRILL_IMAGE}")"
  printf '%s\n' "${result}" >"${results_dir}/${drill_id}.json"
  printf 'restore_drill_result %s\n' "${result}"
  log "result written to ${results_dir}/${drill_id}.json"
  cleanup
  if [[ "${status}" == "pass" ]]; then exit 0; else exit 1; fi
}
trap finish EXIT

fail() {
  failure="$1"
  log "FAILED: $1"
  exit 1
}

# --- 1. Fetch the base backup ---------------------------------------------------------------------
log "drill ${drill_id}: fetching base backup ${backup_name}"
docker volume create --label weir.restore-drill="${drill_id}" "${volume}" >/dev/null
# A fresh volume may be root-owned; the data directory must belong to postgres with mode 0700.
docker run --rm "${docker_args[@]}" -v "${volume}:/var/lib/postgresql/data" --user root --entrypoint sh \
  "${DRILL_IMAGE}" -c "install -d -o postgres -g postgres -m 0700 '${pgdata}'" ||
  fail "could not prepare the data volume"

t0="$(now)"
docker run --rm "${docker_args[@]}" "${env_args[@]}" "${mounts[@]}" --user postgres --entrypoint wal-g \
  "${DRILL_IMAGE}" backup-fetch "${pgdata}" "${backup_name}" ||
  fail "wal-g backup-fetch failed"
fetch_seconds=$(($(now) - t0))
log "base backup fetched in ${fetch_seconds}s"

# --- 2. Recover: replay archived WAL, then promote ------------------------------------------------
docker run --rm "${docker_args[@]}" -v "${volume}:/var/lib/postgresql/data" --user postgres --entrypoint touch \
  "${DRILL_IMAGE}" "${pgdata}/recovery.signal" || fail "could not write recovery.signal"

recovery_args=(
  -c "restore_command=wal-g wal-fetch %f %p"
  -c recovery_target_timeline=latest
  # Never archive from the drill copy into the production archive.
  -c archive_mode=off
  # No reads during recovery, so no need to match the primary's max_connections and friends.
  -c hot_standby=off
  -c shared_buffers=256MB
)
if [[ -n "${DRILL_RECOVERY_TARGET_TIME:-}" ]]; then
  recovery_args+=(-c "recovery_target_time=${DRILL_RECOVERY_TARGET_TIME}" -c recovery_target_action=promote)
fi

t0="$(now)"
docker run -d --name "${container}" "${docker_args[@]}" "${env_args[@]}" "${mounts[@]}" \
  --memory "${DRILL_PG_MEMORY:-2g}" --shm-size 256m \
  "${DRILL_IMAGE}" postgres "${recovery_args[@]}" >/dev/null ||
  fail "could not start the restored server"

log "replaying archived WAL"
deadline=$((started_at + rto_target))
while :; do
  running="$(docker inspect -f '{{.State.Running}}' "${container}" 2>/dev/null || echo false)"
  if [[ "${running}" != "true" ]]; then
    docker logs --tail 30 "${container}" >&2 || true
    fail "the restored server stopped during recovery"
  fi
  in_recovery="$(docker exec "${container}" psql -U postgres -d postgres -AtX -c 'select pg_is_in_recovery()' 2>/dev/null || true)"
  [[ "${in_recovery}" == "f" ]] && break
  (($(now) < deadline)) || fail "recovery did not finish within the RTO target"
  sleep 2
done
recovery_seconds=$(($(now) - t0))
log "recovery finished and server promoted in ${recovery_seconds}s"

# --- 3. Smoke checks ------------------------------------------------------------------------------
log "running smoke checks"
smoke="$(psql_drill "
select json_build_object(
  'extensions', (select coalesce(json_agg(extname order by extname), '[]') from pg_extension
                 where extname in ('vector', 'pgcrypto')),
  'migrations', (select count(*) from drizzle.__drizzle_migrations),
  'public_tables', (select count(*) from pg_tables where schemaname = 'public'),
  'rls_tables', (select count(*) from pg_tables where schemaname = 'public' and rowsecurity),
  'ledger_entries', (select count(*) from public.ledger_entries),
  'pgboss_tables', (select count(*) from pg_tables where schemaname = 'pgboss'),
  'last_replayed_epoch', (select floor(extract(epoch from pg_last_xact_replay_timestamp()))::bigint)
)")" || fail "smoke query failed"

# weir_app (what the apps use) must see no tenant rows without a tenant set: RLS survived.
app_rows="$(psql_drill "set role weir_app; select count(*) from public.ledger_entries")" ||
  fail "weir_app could not query the ledger"
app_rows="${app_rows##*$'\n'}"

expect_ok=null
if [[ -n "${DRILL_EXPECT_SQL:-}" ]]; then
  expect_out="$(psql_drill "${DRILL_EXPECT_SQL}" || true)"
  if [[ "${expect_out}" == "t" ]]; then expect_ok=true; else expect_ok=false; fi
fi

field() { sed -E "s/.*\"$1\" ?: ?([^,}]*).*/\1/" <<<"${smoke}"; }
migrations="$(field migrations)"
public_tables="$(field public_tables)"
rls_tables="$(field rls_tables)"
ledger_entries="$(field ledger_entries)"
pgboss_tables="$(field pgboss_tables)"
last_epoch="$(field last_replayed_epoch)"
extensions="$(sed -E 's/.*"extensions" ?: ?(\[[^]]*\]).*/\1/' <<<"${smoke}")"

checks_json="$(printf '{"extensions":%s,"migrations":%s,"public_tables":%s,"rls_tables":%s,"ledger_entries":%s,"pgboss_tables":%s,"app_role_rows_without_tenant":%s,"expect_sql":%s}' \
  "${extensions}" "${migrations}" "${public_tables}" "${rls_tables}" "${ledger_entries}" "${pgboss_tables}" "${app_rows}" "${expect_ok}")"
log "checks ${checks_json}"

if [[ "${last_epoch}" =~ ^[0-9]+$ ]]; then
  last_replayed_at="\"$(date -u -d "@${last_epoch}" +%Y-%m-%dT%H:%M:%SZ)\""
  data_age_seconds=$((started_at - last_epoch))
fi

[[ "${extensions}" == *'"pgcrypto"'* && "${extensions}" == *'"vector"'* ]] || fail "extensions vector and pgcrypto missing"
((migrations > 0)) || fail "no migrations recorded"
((public_tables > 0 && rls_tables > 0)) || fail "no tables or no row level security"
((pgboss_tables > 0)) || fail "pg-boss schema missing"
[[ "${app_rows}" == "0" ]] || fail "weir_app saw tenant rows without a tenant"
[[ "${expect_ok}" != "false" ]] || fail "DRILL_EXPECT_SQL did not return t"

# --- 4. RTO ---------------------------------------------------------------------------------------
rto_seconds=$(($(now) - started_at))
if ((rto_seconds > rto_target)); then
  fail "RTO ${rto_seconds}s is over the ${rto_target}s target"
fi
log "smoke checks passed; RTO ${rto_seconds}s (target ${rto_target}s)"

# --- 5. amcheck (after the RTO: integrity, not availability) --------------------------------------
if [[ "${amcheck}" == "1" ]]; then
  log "running pg_amcheck (heap and B-tree indexes)"
  if docker exec "${container}" pg_amcheck -U postgres -d "${database}" --install-missing --no-dependent-toast >&2; then
    amcheck_result='"pass"'
  else
    amcheck_result='"fail"'
    fail "pg_amcheck reported corruption"
  fi
fi

status=pass
log "drill passed"
