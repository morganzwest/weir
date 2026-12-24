#!/bin/sh
# Installs Weir on this server (SH3.2). See https://github.com/morganzwest/weir for what it is.
#
#   curl -fsSL https://weir.morganwest.me/install.sh | sudo sh
#   curl -fsSL https://weir.morganwest.me/install.sh | sudo sh -s -- --local      trial, no domain
#
# This small script only downloads one release bundle, checks it against the SHA-256 value written
# below when the release was made, and runs `weirctl install` from it. weirctl does the rest: it is
# readable shell too (infra/selfhost/weirctl). To check before you run, see infra/selfhost/README.md.
#
# Plain POSIX sh, because `sh` is dash on Debian and Ubuntu. Everything is inside functions and the
# last line starts it, so a download that is cut off half way runs nothing.

set -eu

# Filled in by infra/selfhost/build-bundle.sh for each release.
VERSION='@VERSION@'
BUNDLE_SHA256='@BUNDLE_SHA256@'
RELEASE_URL="${WEIR_RELEASE_URL:-https://github.com/morganzwest/weir/releases}"

die() {
  printf '\nError: %s\n' "$*" >&2
  exit 1
}

main() {
  case "$VERSION" in
    v*) ;;
    *) die "this is the source copy of the installer. Download install.sh from ${RELEASE_URL}" ;;
  esac
  [ "$(uname -s)" = Linux ] || die "Weir installs on Linux servers only"
  for tool in curl tar gzip sha256sum bash; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is missing. Install it and try again"
  done

  as_root=''
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || die "run this as root"
    as_root='sudo'
  fi

  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  trap 'exit 1' HUP INT TERM

  printf 'Downloading Weir %s\n' "$VERSION"
  curl -fsSL --retry 3 -o "$work/weir-selfhost.tar.gz" \
    "${RELEASE_URL}/download/${VERSION}/weir-selfhost.tar.gz" ||
    die "could not download the release. Check the internet connection and try again"
  printf '%s  %s\n' "$BUNDLE_SHA256" "$work/weir-selfhost.tar.gz" | sha256sum -c - >/dev/null 2>&1 ||
    die "the download does not match its checksum, so nothing was run"
  mkdir "$work/bundle"
  tar -xzf "$work/weir-selfhost.tar.gz" -C "$work/bundle"

  # stdin is the pipe this script came through; weirctl asks its questions on the terminal instead.
  $as_root bash "$work/bundle/weirctl" install "$@" </dev/null
}

main "$@"
