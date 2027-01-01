#!/bin/sh
set -eu

REPO="${CORVUS_REPO:-zekaptain/corvus}"
INSTALL_DIR="${CORVUS_INSTALL_DIR:-$HOME/.local/bin}"
REQUESTED_VERSION="${CORVUS_VERSION:-}"
BASE_URL_OVERRIDE="${CORVUS_RELEASE_BASE_URL:-}"

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'corvus-install: error: %s\n' "$*" >&2
  exit 1
}

download() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    fail "either curl or wget is required to download corvus"
  fi
}

resolve_latest_tag() {
  latest_url="https://github.com/${REPO}/releases/latest"
  if command -v curl >/dev/null 2>&1; then
    effective="$(curl -fsSL -o /dev/null -w '%{url_effective}' "$latest_url")" || fail "failed to resolve latest release from ${latest_url}"
  elif command -v wget >/dev/null 2>&1; then
    effective="$(wget -q --max-redirect=5 --spider -S "$latest_url" 2>&1 | awk 'tolower($1)=="location:"{loc=$2} END{sub(/\r$/,"",loc); print loc}')" || fail "failed to resolve latest release from ${latest_url}"
  else
    fail "either curl or wget is required to resolve the latest release"
  fi
  tag="${effective##*/}"
  if [ -z "$tag" ] || [ "$tag" = "latest" ]; then
    fail "could not determine latest release tag for ${REPO}"
  fi
  printf '%s\n' "$tag"
}

sha256_file() {
  file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print $1}'
  else
    fail "either sha256sum or shasum is required to verify checksums"
  fi
}

detect_os() {
  raw="$(uname -s)"
  case "$raw" in
    Darwin) printf 'darwin\n' ;;
    Linux) printf 'linux\n' ;;
    *) fail "unsupported operating system: ${raw} (supported: macOS, Linux)" ;;
  esac
}

detect_arch() {
  raw="$(uname -m)"
  case "$raw" in
    arm64 | aarch64) printf 'arm64\n' ;;
    x86_64 | amd64) printf 'x64\n' ;;
    *) fail "unsupported CPU architecture: ${raw} (supported: arm64, x64)" ;;
  esac
}

main() {
  os="$(detect_os)"
  arch="$(detect_arch)"
  asset="corvus-${os}-${arch}"

  if [ -n "$BASE_URL_OVERRIDE" ]; then
    base_url="${BASE_URL_OVERRIDE%/}"
  elif [ -n "$REQUESTED_VERSION" ]; then
    case "$REQUESTED_VERSION" in
      v*) tag="$REQUESTED_VERSION" ;;
      *) tag="v${REQUESTED_VERSION}" ;;
    esac
    base_url="https://github.com/${REPO}/releases/download/${tag}"
  else
    tag="$(resolve_latest_tag)"
    base_url="https://github.com/${REPO}/releases/download/${tag}"
  fi

  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' EXIT INT TERM HUP

  sums_path="${tmp_dir}/SHA256SUMS.txt"
  bin_path="${tmp_dir}/${asset}"

  say "Downloading ${asset}..."
  download "${base_url}/SHA256SUMS.txt" "$sums_path" || fail "failed to download ${base_url}/SHA256SUMS.txt"
  download "${base_url}/${asset}" "$bin_path" || fail "failed to download ${base_url}/${asset}"

  expected="$(awk -v target="$asset" '{name=$2; sub(/^\*/, "", name); if (name==target || name==("./" target)) {print $1; exit}}' "$sums_path")"
  if [ -z "$expected" ]; then
    fail "checksum entry for ${asset} not found in SHA256SUMS.txt"
  fi

  actual="$(sha256_file "$bin_path")"
  if [ "$actual" != "$expected" ]; then
    fail "SHA-256 mismatch for ${asset} (expected ${expected}, got ${actual})"
  fi

  mkdir -p "$INSTALL_DIR"
  staged="${INSTALL_DIR}/.corvus.tmp.$$"
  cp "$bin_path" "$staged"
  chmod 0755 "$staged"
  mv -f "$staged" "${INSTALL_DIR}/corvus"

  say "Installed corvus to ${INSTALL_DIR}/corvus"
  case ":${PATH}:" in
    *":${INSTALL_DIR}:"*) ;;
    *)
      say "Note: ${INSTALL_DIR} is not on your PATH."
      say "Add it with: export PATH=\"${INSTALL_DIR}:\$PATH\""
      ;;
  esac
  say "Next: corvus setup"
}

main "$@"
