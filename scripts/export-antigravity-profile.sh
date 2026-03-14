#!/usr/bin/env bash

set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bash scripts/export-antigravity-profile.sh <output-archive.tar.gz> [--source <profile-dir>]

Examples:
  bash scripts/export-antigravity-profile.sh ~/antigravity-profile.tar.gz
  bash scripts/export-antigravity-profile.sh ~/antigravity-profile.tar.gz --source ~/.config/Antigravity

Notes:
- Run this on your laptop/workstation where Antigravity is already signed in.
- The archive excludes caches and temporary runtime data.
EOF
}

detect_default_source() {
  local os_name
  os_name="$(uname -s)"

  case "$os_name" in
    Linux)
      if [[ -d "$HOME/.config/Antigravity" ]]; then
        printf '%s\n' "$HOME/.config/Antigravity"
        return 0
      fi
      ;;
    Darwin)
      if [[ -d "$HOME/Library/Application Support/Antigravity" ]]; then
        printf '%s\n' "$HOME/Library/Application Support/Antigravity"
        return 0
      fi
      ;;
  esac

  return 1
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

[[ $# -ge 1 ]] || { usage; exit 1; }

OUT_ARCHIVE="$1"
shift

SOURCE_DIR=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --source)
      SOURCE_DIR="${2:-}"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ -z "$SOURCE_DIR" ]]; then
  if ! SOURCE_DIR="$(detect_default_source)"; then
    echo "Could not auto-detect Antigravity profile directory. Use --source <profile-dir>." >&2
    exit 1
  fi
fi

[[ -d "$SOURCE_DIR" ]] || { echo "Profile directory not found: $SOURCE_DIR" >&2; exit 1; }

mkdir -p "$(dirname "$OUT_ARCHIVE")"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

BASENAME="$(basename "$SOURCE_DIR")"
DEST_DIR="$TMP_DIR/$BASENAME"
mkdir -p "$DEST_DIR"

rsync -a \
  --exclude 'Cache/' \
  --exclude 'Code Cache/' \
  --exclude 'GPUCache/' \
  --exclude 'Service Worker/CacheStorage/' \
  --exclude 'logs/' \
  --exclude '*.log' \
  --exclude '*.tmp' \
  "$SOURCE_DIR/" "$DEST_DIR/"

( cd "$TMP_DIR" && tar -czf "$OUT_ARCHIVE" "$BASENAME" )

echo "Profile archive created: $OUT_ARCHIVE"
