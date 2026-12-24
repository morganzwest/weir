#!/usr/bin/env bash
# Entry point of a restore drill instance (T8.5, D-174). Run once by cloud-init as root; also runs by
# hand on any fresh Ubuntu or Debian host with /etc/weir/restore-drill.env in place.
#
# 1. Install Docker Engine (Docker's apt repository) and, where needed, the AWS CLI.
# 2. Log in to the registry (ECR through the instance role) and pull the weir-postgres image.
# 3. Run /usr/local/lib/weir/restore-drill.sh with the outage clock started at kernel boot, so the
#    recorded RTO covers boot, installation, the image pull, the fetch, WAL replay and smoke checks.
#    (The minute or so EC2 spends before the kernel starts is not counted; the runbook adds it.)
# 4. Upload the result JSON (DRILL_RESULT_S3_URI) and power off (DRILL_POWER_OFF).

set -Eeuo pipefail

install -d -m 0750 /var/log/weir /var/lib/weir/restore-drill
exec > >(tee -a /var/log/weir/restore-drill.log) 2>&1

set -a
# shellcheck source=/dev/null
. /etc/weir/restore-drill.env
set +a

log() { printf '%s run-restore-drill %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

# shellcheck disable=SC2329 # invoked by the EXIT trap
power_off() {
  if [[ "${DRILL_POWER_OFF:-true}" == "true" ]]; then
    log "powering off"
    shutdown -P now "restore drill finished" || true
  fi
}
trap power_off EXIT

DRILL_STARTED_AT="$(awk '/^btime/ { print $2 }' /proc/stat)"
export DRILL_STARTED_AT
log "drill for ${WEIR_ENV}; outage clock started at boot ($(date -u -d "@${DRILL_STARTED_AT}" +%Y-%m-%dT%H:%M:%SZ))"

export DEBIAN_FRONTEND=noninteractive
# shellcheck source=/dev/null
. /etc/os-release
apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg
install -m 0755 -d /etc/apt/keyrings
curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
  >/etc/apt/sources.list.d/docker.list
apt-get update
apt-get install -y docker-ce docker-ce-cli containerd.io
systemctl enable --now docker

if [[ "${DRILL_REGISTRY_LOGIN:-none}" == "ecr" || -n "${DRILL_RESULT_S3_URI:-}" ]]; then
  if ! command -v aws >/dev/null; then
    snap install aws-cli --classic
    ln -sf /snap/bin/aws /usr/local/bin/aws
  fi
fi

if [[ "${DRILL_REGISTRY_LOGIN:-none}" == "ecr" ]]; then
  registry="${DRILL_IMAGE%%/*}"
  log "logging in to ${registry}"
  aws ecr get-login-password --region "${DRILL_AWS_REGION}" | docker login --username AWS --password-stdin "${registry}"
fi

log "pulling ${DRILL_IMAGE}"
docker pull -q "${DRILL_IMAGE}"

set +e
bash /usr/local/lib/weir/restore-drill.sh
code=$?
set -e

result="$(find "${DRILL_RESULTS_DIR}" -name 'drill-*.json' -newermt "@${DRILL_STARTED_AT}" | sort | tail -1)"
if [[ -n "${DRILL_RESULT_S3_URI:-}" && -n "${result}" ]]; then
  key="${DRILL_RESULT_S3_URI}${WEIR_ENV}/$(basename "${result}")"
  log "uploading the result to ${key}"
  aws s3 cp --only-show-errors --region "${DRILL_AWS_REGION}" "${result}" "${key}" || log "result upload failed"
fi

if ((code == 0)); then log "restore drill passed"; else log "restore drill FAILED (exit ${code})"; fi
exit "${code}"
