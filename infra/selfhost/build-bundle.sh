#!/usr/bin/env bash
# Builds the files a release publishes for self-hosters (release.yml, SH3.3):
#   weir-selfhost.tar.gz   weirctl, the compose files, the Caddy files and release.env
#   install.sh             the installer, tied to that bundle by version and checksum
#   SHA256SUMS             checksums of both, for people who check before they run
#
# Usage: build-bundle.sh <version, e.g. v1.2.3> <image prefix, e.g. ghcr.io/acme/weir> <output dir>
# The same inputs always give the same bytes.

set -euo pipefail

version="${1:-}" image_prefix="${2:-}" out="${3:-}"
if [[ ! "${version}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || ! "${image_prefix}" =~ ^[a-z0-9][a-z0-9./:_-]*$ || -z "${out}" ]]; then
  echo "usage: build-bundle.sh <vX.Y.Z> <image prefix> <output dir>" >&2
  exit 2
fi
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "${out}"
out="$(cd "${out}" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "${stage}"' EXIT

mkdir -p "${stage}/caddy"
cp "${here}"/docker-compose.yml "${here}"/docker-compose.local.yml "${here}"/weirctl "${here}/../../LICENSE" "${stage}/"
cp "${here}"/caddy/{common.caddy,Caddyfile,Caddyfile.local} "${stage}/caddy/"
printf 'WEIR_VERSION=%s\nIMAGE_PREFIX=%s\n' "${version}" "${image_prefix}" >"${stage}/release.env"
chmod -R u=rwX,go=rX "${stage}"
chmod 0755 "${stage}/weirctl"

tar --sort=name --mtime='2026-01-01 00:00:00Z' --owner=0 --group=0 --numeric-owner --format=gnu \
  -C "${stage}" -cf - . | gzip -n -9 >"${out}/weir-selfhost.tar.gz"
sha="$(sha256sum "${out}/weir-selfhost.tar.gz" | cut -d' ' -f1)"
sed -e "s/@VERSION@/${version}/" -e "s/@BUNDLE_SHA256@/${sha}/" "${here}/install.sh" >"${out}/install.sh"
chmod 0755 "${out}/install.sh"
(cd "${out}" && sha256sum install.sh weir-selfhost.tar.gz >SHA256SUMS)
echo "built ${version} in ${out}"
