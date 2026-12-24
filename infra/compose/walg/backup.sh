#!/usr/bin/env bash
# Nightly WAL-G base backup and retention for Weir (NFR-05, T0.6).
#
# Runs inside the `walg` compose service (weir-postgres image, uid postgres, data directory
# mounted read-only), started by the weir-walg-backup systemd timer:
#   docker compose --profile backup run --rm --no-deps walg
#
# Continuous WAL archiving is separate: Postgres runs `archive_command = 'wal-g wal-push %p'`.
#
# Retention: NFR-05 asks for 35 days. To restore to any point in the last 35 days we need the newest
# full backup taken before that point, so backups older than RETENTION_DAYS + 1 days are deleted,
# together with the WAL that only they need. FIND_FULL never orphans a backup still required.
#
# Environment (set by docker-compose.yml): PGDATA, WALG_S3_PREFIX, WALG_*, AWS_* (S3-compatible
# storage, ADR 0002),
# PG* connection settings for the superuser, WALG_RETENTION_DAYS (default 35).

set -euo pipefail

: "${PGDATA:?PGDATA is required}"
: "${WALG_S3_PREFIX:?WALG_S3_PREFIX is required}"
retention_days="${WALG_RETENTION_DAYS:-35}"

if ! [[ "${retention_days}" =~ ^[0-9]+$ ]] || ((retention_days < 1)); then
  echo "WALG_RETENTION_DAYS must be a positive integer, got '${retention_days}'" >&2
  exit 2
fi

log() {
  printf '%s walg-backup %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"
}

# Reports this successful backup to the OTel collector as the gauge
# weir_backup_last_success_timestamp_seconds, which the BackupTooOld alert watches (T8.1, D-176,
# docs/runbooks/observability.md). OTLP/HTTP JSON over bash's /dev/tcp, as the image has no curl.
# Best effort: a collector that is down never fails the backup (the alert then fires, which is
# right: nobody can see the backups).
report_success() {
  local host="${OTEL_COLLECTOR_HOST:-otel-collector}" port="${OTEL_COLLECTOR_PORT:-4318}"
  local now_s body
  now_s="$(date -u +%s)"
  body="$(printf '{"resourceMetrics":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"weir-walg"}}]},"scopeMetrics":[{"scope":{"name":"weir.walg"},"metrics":[{"name":"weir_backup_last_success_timestamp_seconds","description":"Unix time of the last successful WAL-G base backup","gauge":{"dataPoints":[{"timeUnixNano":"%s000000000","asDouble":%s}]}}]}]}]}' "${now_s}" "${now_s}")"
  # shellcheck disable=SC2016 # $1..$3 expand in the inner shell
  if timeout 10 bash -c '
    exec 3<>"/dev/tcp/$1/$2" || exit 1
    printf "POST /v1/metrics HTTP/1.1\r\nHost: %s:%s\r\nContent-Type: application/json\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s" \
      "$1" "$2" "${#3}" "$3" >&3
    IFS= read -r status <&3
    [[ "${status}" == "HTTP/1.1 2"* ]]
  ' _ "${host}" "${port}" "${body}"; then
    log "reported the backup time to the collector"
  else
    log "could not report the backup time to the collector (the backup itself succeeded)"
  fi
}

log "base backup starting"
wal-g backup-push "${PGDATA}"
log "base backup finished"

cutoff="$(date -u -d "-$((retention_days + 1)) days" +%Y-%m-%dT%H:%M:%SZ)"
log "deleting backups and WAL older than ${cutoff} (retention ${retention_days} days)"
wal-g delete before FIND_FULL "${cutoff}" --confirm

log "backups now held:"
wal-g backup-list
report_success
log "done"
