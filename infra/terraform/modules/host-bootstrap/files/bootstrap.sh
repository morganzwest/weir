#!/usr/bin/env bash
# Weir host bootstrap (T0.6, ADR 0002): turns any Ubuntu 24.04 (or Debian 12) VM into a Weir
# host. Provider neutral: the same script runs on AWS EC2, Hetzner, DigitalOcean, OVH, Azure, GCP
# or a machine under a desk.
#
# Normally written and started by cloud-init (templates/cloud-init.yaml.tftpl). To run it by hand,
# copy this directory's files/ to the host and run, as root:
#   WEIR_ENV=staging DATA_DEVICE=/dev/sdb bash bootstrap.sh
# Idempotent: safe to re-run. Releases arrive later through weir-deploy-bundle (SSH or SSM);
# nothing here starts the stack.
#
# Settings: environment variables, or /etc/weir/bootstrap.env (written by cloud-init):
#   WEIR_ENV             environment name (default staging)
#   DATA_DEVICE             block device for the Postgres data, e.g. /dev/disk/by-id/...; empty =
#                           use a directory on the root disk (small or dev hosts only)
#   DATA_MOUNT              mount point of the data device (default /mnt/pgdata)
#   WEIR_CONFIG_SOURCE   where deploy.sh reads env files: file (default) or ssm (AWS)
#   INSTALL_AWS_CLI         true to install the AWS CLI (needed for ssm config source and ECR)
#   ENABLE_SSM_AGENT        true to enable the SSM agent shipped with Ubuntu's AWS images
#   DEPLOY_KEY_FILE         file holding the CI deploy public key (default
#                           /etc/weir/deploy_authorized_key); absent or empty = no SSH deploys
#   DEPLOY_USER             SSH deploy user (default weir-deploy)
#   METADATA_FROM_EGRESS    true to let the compose `egress` network reach the instance metadata
#                           service (AWS: instance role for WAL-G); every other container network is
#                           always refused it (weir-metadata-guard)
#   DOCKER_SOURCE           docker (default): Docker's apt repository; distro: the distribution's own
#                           docker.io, docker-compose-v2 and docker-buildx, for releases Docker does
#                           not publish packages for yet, e.g. Ubuntu 26.04 (D-329)
#   SSH_PASSWORD_AUTH       no (default): keys only; keep: leave the host's own password login
#                           setting as it is; root still needs a key (D-329)
#
# Files expected next to this script (cloud-init writes them to /usr/local/lib/weir/):
#   weir-deploy-bundle, weir-deploy-ssh, weir-metadata-guard   (this module's files/)
#   deploy.sh                                                           (infra/scripts/deploy.sh)
#   weir-walg-backup.service, weir-walg-backup.timer              (infra/systemd/)
# They are installed root-owned; releases never replace them (ADR 0002 section 6). Re-run this
# script to update them.

set -Eeuo pipefail

if [[ -r /etc/weir/bootstrap.env ]]; then
  set -a
  # shellcheck source=/dev/null
  . /etc/weir/bootstrap.env
  set +a
fi

readonly WEIR_ENV="${WEIR_ENV:-staging}"
readonly DATA_DEVICE="${DATA_DEVICE:-}"
readonly DATA_MOUNT="${DATA_MOUNT:-/mnt/pgdata}"
readonly WEIR_CONFIG_SOURCE="${WEIR_CONFIG_SOURCE:-file}"
readonly INSTALL_AWS_CLI="${INSTALL_AWS_CLI:-false}"
readonly ENABLE_SSM_AGENT="${ENABLE_SSM_AGENT:-false}"
readonly DEPLOY_KEY_FILE="${DEPLOY_KEY_FILE:-/etc/weir/deploy_authorized_key}"
readonly DEPLOY_USER="${DEPLOY_USER:-weir-deploy}"
readonly METADATA_FROM_EGRESS="${METADATA_FROM_EGRESS:-false}"
readonly DOCKER_SOURCE="${DOCKER_SOURCE:-docker}"
readonly SSH_PASSWORD_AUTH="${SSH_PASSWORD_AUTH:-no}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR

[[ "${EUID}" -eq 0 ]] || { echo "bootstrap.sh must run as root" >&2; exit 1; }
[[ "${WEIR_ENV}" =~ ^[a-z][a-z0-9-]{1,19}$ ]] || { echo "invalid WEIR_ENV" >&2; exit 2; }
[[ "${WEIR_CONFIG_SOURCE}" =~ ^(file|ssm)$ ]] || { echo "WEIR_CONFIG_SOURCE must be file or ssm" >&2; exit 2; }
[[ "${METADATA_FROM_EGRESS}" =~ ^(true|false)$ ]] || { echo "METADATA_FROM_EGRESS must be true or false" >&2; exit 2; }
[[ "${DOCKER_SOURCE}" =~ ^(docker|distro)$ ]] || { echo "DOCKER_SOURCE must be docker or distro" >&2; exit 2; }
[[ "${SSH_PASSWORD_AUTH}" =~ ^(no|keep)$ ]] || { echo "SSH_PASSWORD_AUTH must be no or keep" >&2; exit 2; }
for f in weir-deploy-bundle weir-deploy-ssh weir-metadata-guard deploy.sh \
  weir-walg-backup.service weir-walg-backup.timer; do
  [[ -f "${SCRIPT_DIR}/${f}" ]] || { echo "${SCRIPT_DIR}/${f} is missing" >&2; exit 2; }
done

install -d -m 0755 /var/log/weir
exec > >(tee -a /var/log/weir/bootstrap.log) 2>&1
set -x

export DEBIAN_FRONTEND=noninteractive
# shellcheck source=/dev/null
. /etc/os-release

# --- Packages ------------------------------------------------------------------------------------

apt-get update
apt-get install -y --no-install-recommends ca-certificates curl gnupg e2fsprogs util-linux sudo \
  unattended-upgrades jq iptables

# The two sources conflict (containerd.io against containerd), so a host never switches silently.
pkg_installed() { dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed'; }
if [[ "${DOCKER_SOURCE}" == docker ]]; then
  if pkg_installed docker.io; then
    echo "docker.io (distribution) is installed; remove it or set DOCKER_SOURCE=distro" >&2
    exit 1
  fi
  # Docker Engine from Docker's apt repository (the default on Ubuntu 24.04 and Debian 12).
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    >/etc/apt/sources.list.d/docker.list
  apt-get update
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
else
  if pkg_installed docker-ce; then
    echo "docker-ce (Docker's repository) is installed; remove it or set DOCKER_SOURCE=docker" >&2
    exit 1
  fi
  # The distribution's own packages (D-329). Ubuntu 26.04 ships Docker 29 and compose v2, patched
  # through unattended-upgrades with the rest of the host.
  apt-get install -y docker.io docker-compose-v2 docker-buildx
fi
# weir-deploy runs `docker compose ... up --wait`: fail here, not at the first release.
docker compose version

# live-restore keeps containers running across Docker daemon upgrades (unattended-upgrades).
install -d -m 0755 /etc/docker
cat >/etc/docker/daemon.json <<'JSON'
{
  "live-restore": true,
  "log-driver": "json-file",
  "log-opts": { "max-size": "50m", "max-file": "5" }
}
JSON

# AWS CLI only where something needs it: SSM config source, ECR images. Canonical's AWS images ship
# the SSM agent as a snap that registers through the instance role.
if [[ "${INSTALL_AWS_CLI}" == true ]]; then
  command -v snap >/dev/null || { echo "INSTALL_AWS_CLI needs snapd (Ubuntu)" >&2; exit 1; }
  snap list aws-cli >/dev/null 2>&1 || snap install aws-cli --classic
  ln -sf /snap/bin/aws /usr/local/bin/aws
fi
if [[ "${ENABLE_SSM_AGENT}" == true ]]; then
  if snap list amazon-ssm-agent >/dev/null 2>&1; then
    snap start --enable amazon-ssm-agent || true
  fi
fi

# --- Data volume -----------------------------------------------------------------------------------

install -d -m 0755 "${DATA_MOUNT}"
if [[ -n "${DATA_DEVICE}" ]]; then
  for _ in $(seq 1 120); do
    [[ -e "${DATA_DEVICE}" ]] && break
    sleep 5
  done
  [[ -e "${DATA_DEVICE}" ]] || { echo "data device ${DATA_DEVICE} is not attached" >&2; exit 1; }

  # Format only on a positive "nothing on this device" answer, never because a probe failed. blkid
  # alone cannot tell: it exits 2 both for "no signature" and when it cannot open the device. So
  # wipefs (no-act) lists every signature it finds (filesystem, RAID member, partition table) and
  # fails if it cannot read the device; only an empty list from a successful run, confirmed by a
  # low-level blkid probe, counts as blank.
  [[ -b "${DATA_DEVICE}" ]] || { echo "${DATA_DEVICE} is not a block device" >&2; exit 1; }
  udevadm settle || true
  signatures="$(wipefs --no-act --noheadings --output TYPE "${DATA_DEVICE}")" ||
    { echo "cannot probe ${DATA_DEVICE}; not formatting it" >&2; exit 1; }
  if [[ -z "${signatures}" ]]; then
    probe=0
    blkid -p "${DATA_DEVICE}" >/dev/null 2>&1 || probe=$?
    [[ "${probe}" -eq 2 ]] ||
      { echo "wipefs found nothing on ${DATA_DEVICE} but blkid exits ${probe}; not formatting it" >&2; exit 1; }
    mkfs.ext4 -L pgdata -m 0 "${DATA_DEVICE}"
  fi

  fs_type="$(blkid -p -s TYPE -o value "${DATA_DEVICE}" || true)"
  [[ "${fs_type}" == ext4 ]] ||
    { echo "${DATA_DEVICE} holds '${fs_type:-a partition table or unknown data}', not ext4; refusing to use it" >&2; exit 1; }
  fs_uuid="$(blkid -p -s UUID -o value "${DATA_DEVICE}")"
  [[ -n "${fs_uuid}" ]] || { echo "${DATA_DEVICE} has no filesystem UUID" >&2; exit 1; }
  if ! grep -q "${fs_uuid}" /etc/fstab; then
    echo "UUID=${fs_uuid} ${DATA_MOUNT} ext4 defaults,noatime,nofail,x-systemd.device-timeout=120 0 2" >>/etc/fstab
  fi
  systemctl daemon-reload
  mountpoint -q "${DATA_MOUNT}" || mount "${DATA_MOUNT}"

  # Docker (and so Postgres) must never start on an empty directory if the volume failed to mount.
  install -d -m 0755 /etc/systemd/system/docker.service.d
  cat >/etc/systemd/system/docker.service.d/weir-pgdata.conf <<UNIT
[Unit]
RequiresMountsFor=${DATA_MOUNT}
UNIT
else
  echo "DATA_DEVICE is empty: Postgres data stays on the root disk at ${DATA_MOUNT}"
fi

# --- Instance metadata guard -------------------------------------------------------------------------

# Container networks with a gateway (edge, Docker's default bridge) must not reach 169.254.169.254;
# only the compose egress network may, and only when METADATA_FROM_EGRESS=true
# (docs/adr/0001-egress.md). The unit runs before Docker on every boot; Docker does not start if it
# fails.
install -o root -g root -m 0755 "${SCRIPT_DIR}/weir-metadata-guard" /usr/local/sbin/weir-metadata-guard
guard_args=""
if [[ "${METADATA_FROM_EGRESS}" == true ]]; then guard_args=" --allow-egress"; fi
cat >/etc/systemd/system/weir-metadata-guard.service <<UNIT
[Unit]
Description=Weir: refuse instance metadata to container networks (ADR 0001)
DefaultDependencies=no
After=local-fs.target
Before=docker.service network-pre.target
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/weir-metadata-guard${guard_args}

[Install]
WantedBy=multi-user.target
RequiredBy=docker.service
UNIT
systemctl daemon-reload
systemctl reenable weir-metadata-guard.service
systemctl restart weir-metadata-guard.service
systemctl daemon-reload
systemctl enable docker
systemctl restart docker

# --- Weir directories and deploy entry point ----------------------------------------------------

install -d -m 0750 /opt/weir /opt/weir/releases /opt/weir/config
install -d -m 0755 /etc/weir
cat >/etc/weir/deploy.env <<ENV
WEIR_ENV=${WEIR_ENV}
WEIR_CONFIG_SOURCE=${WEIR_CONFIG_SOURCE}
ENV
chmod 0644 /etc/weir/deploy.env

# Everything that runs as root on the host comes from here, root-owned, never from a release bundle:
# a release chooses an image tag and ships data that weir-deploy checks (ADR 0002 section 6).
install -o root -g root -m 0755 "${SCRIPT_DIR}/weir-deploy-bundle" /usr/local/sbin/weir-deploy-bundle
install -o root -g root -m 0755 "${SCRIPT_DIR}/deploy.sh" /usr/local/sbin/weir-deploy
install -o root -g root -m 0755 "${SCRIPT_DIR}/weir-deploy-ssh" /usr/local/bin/weir-deploy-ssh

# Nightly WAL-G base backup (NFR-05). weir-deploy enables the timer once a release is installed.
for unit in weir-walg-backup.service weir-walg-backup.timer; do
  install -o root -g root -m 0644 "${SCRIPT_DIR}/${unit}" "/etc/systemd/system/${unit}"
done
systemctl daemon-reload

# --- SSH ---------------------------------------------------------------------------------------------

# Keys only, everywhere (default). Lower-numbered drop-ins win over cloud-init's 50-cloud-init.conf.
# SSH_PASSWORD_AUTH=keep leaves password login to the host's own settings (D-329); root still needs
# a key and empty passwords stay refused. Rewritten on every run, so switching back to `no` works.
if [[ -d /etc/ssh/sshd_config.d ]]; then
  {
    if [[ "${SSH_PASSWORD_AUTH}" == no ]]; then
      printf '%s\n' 'PasswordAuthentication no' 'KbdInteractiveAuthentication no'
    fi
    printf '%s\n' 'PermitRootLogin prohibit-password' 'PermitEmptyPasswords no' 'X11Forwarding no'
  } >/etc/ssh/sshd_config.d/10-weir.conf
  if sshd -t; then
    systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null || true
  else
    rm -f /etc/ssh/sshd_config.d/10-weir.conf
    echo "sshd rejected the Weir drop-in; left the SSH configuration unchanged" >&2
  fi
fi

# CI deploy user: no shell, no docker group, one forced command. The key can only run
#   ssh weir-deploy@host deploy <tag> < bundle.tar.gz
# which ends in `sudo weir-deploy-bundle <tag>` (the only sudo rule it has). That runs the host's
# own weir-deploy with the bundle as data, so the key chooses a release, not commands.
if [[ -s "${DEPLOY_KEY_FILE}" ]]; then
  id -u "${DEPLOY_USER}" >/dev/null 2>&1 ||
    useradd --system --create-home --home-dir "/home/${DEPLOY_USER}" --shell /bin/sh "${DEPLOY_USER}"
  install -d -m 0700 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" "/home/${DEPLOY_USER}/.ssh"
  key="$(grep -E '^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|ssh-rsa) [A-Za-z0-9+/=]+' "${DEPLOY_KEY_FILE}" | head -n 1 | cut -d' ' -f1,2 || true)"
  [[ -n "${key}" ]] || { echo "${DEPLOY_KEY_FILE} holds no usable public key" >&2; exit 1; }
  printf 'restrict,command="/usr/local/bin/weir-deploy-ssh" %s weir-ci-deploy\n' "${key}" \
    >"/home/${DEPLOY_USER}/.ssh/authorized_keys"
  chown "${DEPLOY_USER}:${DEPLOY_USER}" "/home/${DEPLOY_USER}/.ssh/authorized_keys"
  chmod 0600 "/home/${DEPLOY_USER}/.ssh/authorized_keys"

  printf '%s ALL=(root) NOPASSWD: /usr/local/sbin/weir-deploy-bundle\n' "${DEPLOY_USER}" \
    >/etc/sudoers.d/weir-deploy.next
  chmod 0440 /etc/sudoers.d/weir-deploy.next
  visudo -cf /etc/sudoers.d/weir-deploy.next
  mv /etc/sudoers.d/weir-deploy.next /etc/sudoers.d/weir-deploy
else
  echo "no deploy key: SSH deploys disabled (SSM or manual deploys only)"
fi

echo "bootstrap complete"
