#!/usr/bin/env bash

set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  bash scripts/migrate-antigravity-profile.sh <server-user@server-host> [options]

Options:
  --source <local-profile-dir>        Local Antigravity profile directory
                                      (default: auto-detect)
  --remote-data-dir <path>            Remote AG_USER_DATA_DIR target
                                      (default: ~/.antigravity-server-data)
  --service-prefix <prefix>           Restart <prefix>-ide and <prefix>-bot after import
                                      (example: agsc-yash)
  --remote-archive <path>             Remote temp archive path
                                      (default: /tmp/antigravity-profile-<user>.tar.gz)
  --keep-archives                     Do not delete local/remote temp archives
  --no-restart                        Do not restart remote services

Examples:
  bash scripts/migrate-antigravity-profile.sh raid@10.0.0.5 --service-prefix agsc-yash

  bash scripts/migrate-antigravity-profile.sh user@server \
    --source ~/.config/Antigravity \
    --remote-data-dir /home/user/.antigravity-server-data \
    --service-prefix agsc-myinstance

What it does:
  1) Exports local signed-in profile
  2) Uploads archive to server
  3) Imports into remote data dir (backs up existing dir)
  4) Optionally restarts IDE+bot services
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

[[ $# -ge 1 ]] || { usage; exit 1; }

SERVER="$1"
shift

SOURCE_DIR=""
REMOTE_DATA_DIR="~/.antigravity-server-data"
SERVICE_PREFIX=""
NO_RESTART=0
KEEP_ARCHIVES=0
REMOTE_ARCHIVE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source)
      SOURCE_DIR="${2:-}"
      shift 2
      ;;
    --remote-data-dir)
      REMOTE_DATA_DIR="${2:-}"
      shift 2
      ;;
    --service-prefix)
      SERVICE_PREFIX="${2:-}"
      shift 2
      ;;
    --remote-archive)
      REMOTE_ARCHIVE="${2:-}"
      shift 2
      ;;
    --keep-archives)
      KEEP_ARCHIVES=1
      shift
      ;;
    --no-restart)
      NO_RESTART=1
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
EXPORT_SCRIPT="$SCRIPT_DIR/export-antigravity-profile.sh"

if [[ ! -x "$EXPORT_SCRIPT" ]]; then
  echo "Export script not found or not executable: $EXPORT_SCRIPT" >&2
  exit 1
fi

LOCAL_ARCHIVE="$(mktemp /tmp/antigravity-profile.XXXXXX.tar.gz)"
LOCAL_ARCHIVE_NAME="$(basename "$LOCAL_ARCHIVE")"
if [[ -z "$REMOTE_ARCHIVE" ]]; then
  REMOTE_ARCHIVE="/tmp/${LOCAL_ARCHIVE_NAME}"
fi

cleanup() {
  if [[ "$KEEP_ARCHIVES" -eq 0 ]]; then
    rm -f "$LOCAL_ARCHIVE"
    ssh "$SERVER" "rm -f '$REMOTE_ARCHIVE'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "[1/4] Exporting local Antigravity profile..."
if [[ -n "$SOURCE_DIR" ]]; then
  bash "$EXPORT_SCRIPT" "$LOCAL_ARCHIVE" --source "$SOURCE_DIR"
else
  bash "$EXPORT_SCRIPT" "$LOCAL_ARCHIVE"
fi

echo "[2/4] Uploading archive to $SERVER:$REMOTE_ARCHIVE ..."
scp "$LOCAL_ARCHIVE" "$SERVER:$REMOTE_ARCHIVE"

echo "[3/4] Importing on remote host..."
ssh "$SERVER" "set -e; \
  TARGET=\"$REMOTE_DATA_DIR\"; \
  ARCHIVE=\"$REMOTE_ARCHIVE\"; \
  TARGET=\"\$(python3 - <<'PY' \"\$TARGET\"\nimport os, sys\nprint(os.path.abspath(os.path.expanduser(sys.argv[1])))\nPY\n)\"; \
  if [ -d \"\$TARGET\" ]; then \
    BACKUP=\"\${TARGET}.backup-\$(date +%Y%m%d-%H%M%S)\"; \
    mv \"\$TARGET\" \"\$BACKUP\"; \
    echo \"Backup created: \$BACKUP\"; \
  fi; \
  TMP=\"\$(mktemp -d)\"; \
  tar -xzf \"\$ARCHIVE\" -C \"\$TMP\"; \
  ROOT=\"\$(find \"\$TMP\" -mindepth 1 -maxdepth 1 -type d | head -n 1)\"; \
  test -n \"\$ROOT\"; \
  mkdir -p \"\$TARGET\"; \
  rsync -a \"\$ROOT/\" \"\$TARGET/\"; \
  rm -rf \"\$TMP\"; \
  echo \"Imported into: \$TARGET\""

if [[ "$NO_RESTART" -eq 0 && -n "$SERVICE_PREFIX" ]]; then
  echo "[4/4] Restarting remote services: ${SERVICE_PREFIX}-ide and ${SERVICE_PREFIX}-bot ..."
  ssh "$SERVER" "systemctl --user restart '${SERVICE_PREFIX}-ide' '${SERVICE_PREFIX}-bot'; \
    sleep 3; \
    echo \"Service states:\"; \
    systemctl --user is-active '${SERVICE_PREFIX}-xvfb' '${SERVICE_PREFIX}-ide' '${SERVICE_PREFIX}-bot' | cat"
else
  echo "[4/4] Skipping service restart."
  echo "      To restart manually: systemctl --user restart <service-prefix>-ide <service-prefix>-bot"
fi

echo "✅ Migration complete."
