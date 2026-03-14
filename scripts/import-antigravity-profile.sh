#!/usr/bin/env bash

set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bash scripts/import-antigravity-profile.sh <profile-archive.tar.gz> <target-user-data-dir>

Examples:
  bash scripts/import-antigravity-profile.sh ~/antigravity-profile.tar.gz ~/.antigravity-server-data
  bash scripts/import-antigravity-profile.sh /tmp/profile.tar.gz /srv/ag-instance/.antigravity-server-data

Notes:
- Run this on the server.
- Existing target directory is backed up automatically.
- This script does NOT restart services.
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

[[ $# -eq 2 ]] || { usage; exit 1; }

ARCHIVE="$1"
TARGET_DIR="$2"

[[ -f "$ARCHIVE" ]] || { echo "Archive not found: $ARCHIVE" >&2; exit 1; }

TARGET_DIR="$(python3 - <<'PY' "$TARGET_DIR"
import os, sys
print(os.path.abspath(sys.argv[1]))
PY
)"

mkdir -p "$(dirname "$TARGET_DIR")"

if [[ -d "$TARGET_DIR" ]]; then
  BACKUP_DIR="${TARGET_DIR}.backup-$(date +%Y%m%d-%H%M%S)"
  mv "$TARGET_DIR" "$BACKUP_DIR"
  echo "Existing profile backed up to: $BACKUP_DIR"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

tar -xzf "$ARCHIVE" -C "$TMP_DIR"

EXTRACTED_ROOT="$(find "$TMP_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
[[ -n "$EXTRACTED_ROOT" ]] || { echo "Archive does not contain a directory root." >&2; exit 1; }

mkdir -p "$TARGET_DIR"
rsync -a "$EXTRACTED_ROOT/" "$TARGET_DIR/"

echo "Profile imported into: $TARGET_DIR"
echo "Next: set AG_USER_DATA_DIR=$TARGET_DIR in .env and restart only when you're ready."
