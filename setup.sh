#!/usr/bin/env bash

set -euo pipefail

BOT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$BOT_DIR/.env"
ENV_EXAMPLE="$BOT_DIR/.env.example"
SYSTEMD_DIR="$HOME/.config/systemd/user"
DEFAULT_WORKSPACE_ROOT="$(dirname "$BOT_DIR")"
DEFAULT_INSTANCE_NAME="$(basename "$DEFAULT_WORKSPACE_ROOT" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9]/-/g; s/-\{2,\}/-/g; s/^-//; s/-$//')"
DEFAULT_SERVICE_PREFIX="${SERVICE_PREFIX:-agsc-${DEFAULT_INSTANCE_NAME:-default}}"
USER_ID="$(id -u)"
DEFAULT_CDP_PORT="${CDP_PORT:-$((11000 + (USER_ID % 1000)))}"
DEFAULT_DISPLAY_NUM="${DISPLAY_NUM:-:$((20 + (USER_ID % 100)))}"
LOCAL_XVFB_ROOT="$BOT_DIR/xvfb_local/root"
AUTO_ACCEPT=false

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

info() { printf "${CYAN}[INFO]${NC} %s\n" "$1"; }
ok() { printf "${GREEN}[OK]${NC} %s\n" "$1"; }
warn() { printf "${YELLOW}[WARN]${NC} %s\n" "$1"; }
die() { printf "${RED}[ERROR]${NC} %s\n" "$1"; exit 1; }

find_executable() {
    local name="$1"
    shift
    local candidate

    if command -v "$name" >/dev/null 2>&1; then
        command -v "$name"
        return 0
    fi

    for candidate in "$@"; do
        if [[ -n "$candidate" && -x "$candidate" ]]; then
            printf "%s\n" "$candidate"
            return 0
        fi
    done

    return 1
}

current_env_value() {
    local key="$1"
    if [[ -f "$ENV_FILE" ]]; then
        awk -F= -v target="$key" '$1 == target { sub(/^[^=]*=/, "", $0); print $0; exit }' "$ENV_FILE"
    fi
}

upsert_env() {
    local key="$1"
    local value="$2"

    if grep -q "^${key}=" "$ENV_FILE" 2>/dev/null; then
        sed -i "s|^${key}=.*|${key}=${value}|" "$ENV_FILE"
    else
        printf "%s=%s\n" "$key" "$value" >> "$ENV_FILE"
    fi
}

quote_systemd() {
    printf '"%s"' "$(printf '%s' "$1" | sed 's/[\"\\$`]/\\&/g')"
}

prompt_with_default() {
    local prompt="$1"
    local default_value="$2"
    local __resultvar="$3"
    local input=""

    if [[ "$AUTO_ACCEPT" == "true" ]]; then
        printf -v "$__resultvar" '%s' "$default_value"
        return 0
    fi

    read -rp "$prompt [default: $default_value]: " input
    printf -v "$__resultvar" '%s' "${input:-$default_value}"
}

for arg in "$@"; do
    case "$arg" in
        -y|--yes) AUTO_ACCEPT=true ;;
        *)
            die "Unknown option: $arg. Supported: --yes"
            ;;
    esac
done

echo
echo "=============================================="
echo "  Antigravity Server Control Setup"
echo "=============================================="
echo

mkdir -p "$SYSTEMD_DIR"

if [[ ! -f "$ENV_FILE" ]]; then
    [[ -f "$ENV_EXAMPLE" ]] || die ".env.example is missing."
    cp "$ENV_EXAMPLE" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    warn "Created $ENV_FILE from template."
fi

NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || die "Node.js 18+ is required."

AG_BIN_DETECTED="$(find_executable antigravity \
    "$(current_env_value AG_BIN)" \
    "$HOME/Antigravity/antigravity" \
    "$HOME/.local/bin/antigravity" \
    "$HOME/bin/antigravity" || true)"

XVFB_BIN_DETECTED="$(find_executable Xvfb \
    "$(current_env_value XVFB_BIN)" \
    "$LOCAL_XVFB_ROOT/usr/bin/Xvfb" \
    "$BOT_DIR/xvfb_local/usr/bin/Xvfb" || true)"

if [[ -z "$XVFB_BIN_DETECTED" && -d "$BOT_DIR/xvfb_local" ]] && compgen -G "$BOT_DIR/xvfb_local/*.deb" >/dev/null; then
    info "Preparing local Xvfb bundle from xvfb_local/*.deb ..."
    bash "$BOT_DIR/scripts/prepare-local-xvfb.sh"
    XVFB_BIN_DETECTED="$(find_executable Xvfb \
        "$LOCAL_XVFB_ROOT/usr/bin/Xvfb" \
        "$BOT_DIR/xvfb_local/usr/bin/Xvfb" || true)"
fi

echo "Project directory : $BOT_DIR"
echo "Node.js           : $NODE_BIN"
echo "Antigravity       : ${AG_BIN_DETECTED:-not found}"
echo "Xvfb              : ${XVFB_BIN_DETECTED:-not found}"
echo "Auto-accept       : ${AUTO_ACCEPT}"
echo

WORKSPACE_ROOT_DEFAULT="$(current_env_value AUTHORIZED_WORKSPACE_ROOT)"
WORKSPACE_ROOT_DEFAULT="${WORKSPACE_ROOT_DEFAULT:-$DEFAULT_WORKSPACE_ROOT}"
prompt_with_default "Workspace root" "$WORKSPACE_ROOT_DEFAULT" WORKSPACE_ROOT
[[ "$WORKSPACE_ROOT" = /* ]] || die "Workspace root must be an absolute path."
mkdir -p "$WORKSPACE_ROOT"

SERVICE_PREFIX_DEFAULT="$(current_env_value SERVICE_PREFIX)"
SERVICE_PREFIX_DEFAULT="${SERVICE_PREFIX_DEFAULT:-$DEFAULT_SERVICE_PREFIX}"
prompt_with_default "Service prefix" "$SERVICE_PREFIX_DEFAULT" SERVICE_PREFIX
[[ "$SERVICE_PREFIX" =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || die "Service prefix may only use letters, numbers, _ and -."

prompt_with_default "Antigravity executable" "${AG_BIN_DETECTED:-none}" AG_BIN
[[ -n "$AG_BIN" && -x "$AG_BIN" ]] || die "Antigravity executable not found. Set AG_BIN in .env or rerun setup with a valid path."

prompt_with_default "Xvfb executable" "${XVFB_BIN_DETECTED:-none}" XVFB_BIN
[[ -n "$XVFB_BIN" && -x "$XVFB_BIN" ]] || die "Xvfb executable not found. Install it or provide a local path."

CDP_PORT_DEFAULT="$(current_env_value CDP_PORT)"
CDP_PORT_DEFAULT="${CDP_PORT_DEFAULT:-$DEFAULT_CDP_PORT}"
prompt_with_default "CDP port" "$CDP_PORT_DEFAULT" CDP_PORT

DISPLAY_NUM_DEFAULT="$(current_env_value DISPLAY_NUM)"
DISPLAY_NUM_DEFAULT="${DISPLAY_NUM_DEFAULT:-$DEFAULT_DISPLAY_NUM}"
prompt_with_default "Display number" "$DISPLAY_NUM_DEFAULT" DISPLAY_NUM

DEFAULT_USER_DATA_DIR="$(current_env_value AG_USER_DATA_DIR)"
DEFAULT_USER_DATA_DIR="${DEFAULT_USER_DATA_DIR:-$WORKSPACE_ROOT/.antigravity-server-data}"
prompt_with_default "Antigravity user data directory" "$DEFAULT_USER_DATA_DIR" AG_USER_DATA_DIR
mkdir -p "$AG_USER_DATA_DIR"

DEFAULT_EXTERNAL_CAPTURE_FILE="$(current_env_value AG_EXTERNAL_OPEN_CAPTURE_FILE)"
DEFAULT_EXTERNAL_CAPTURE_FILE="${DEFAULT_EXTERNAL_CAPTURE_FILE:-$AG_USER_DATA_DIR/external-open.jsonl}"
prompt_with_default "External URL capture file" "$DEFAULT_EXTERNAL_CAPTURE_FILE" AG_EXTERNAL_OPEN_CAPTURE_FILE

upsert_env "AUTHORIZED_WORKSPACE_ROOT" "$WORKSPACE_ROOT"
upsert_env "SERVICE_PREFIX" "$SERVICE_PREFIX"
upsert_env "AG_BIN" "$AG_BIN"
upsert_env "XVFB_BIN" "$XVFB_BIN"
upsert_env "CDP_PORT" "$CDP_PORT"
upsert_env "DISPLAY_NUM" "$DISPLAY_NUM"
upsert_env "AG_USER_DATA_DIR" "$AG_USER_DATA_DIR"
upsert_env "AG_EXTERNAL_OPEN_CAPTURE_FILE" "$AG_EXTERNAL_OPEN_CAPTURE_FILE"
chmod 600 "$ENV_FILE"

XVFB_SERVICE="${SERVICE_PREFIX}-xvfb"
IDE_SERVICE="${SERVICE_PREFIX}-ide"
BOT_SERVICE="${SERVICE_PREFIX}-bot"

cat > "$SYSTEMD_DIR/${XVFB_SERVICE}.service" <<EOF
[Unit]
Description=Virtual display for Antigravity Server Control
After=network.target

[Service]
Type=simple
ExecStart=$(quote_systemd "$XVFB_BIN") $DISPLAY_NUM -ac -screen 0 1920x1080x24
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

cat > "$SYSTEMD_DIR/${IDE_SERVICE}.service" <<EOF
[Unit]
Description=Antigravity IDE for Antigravity Server Control
After=${XVFB_SERVICE}.service
Requires=${XVFB_SERVICE}.service

[Service]
Type=simple
Environment=DISPLAY=$DISPLAY_NUM
Environment=PATH=$BOT_DIR/scripts/bin:/usr/local/bin:/usr/bin:/bin
Environment=AG_EXTERNAL_OPEN_CAPTURE_FILE=$AG_EXTERNAL_OPEN_CAPTURE_FILE
ExecStart=$(quote_systemd "$AG_BIN") $(quote_systemd "$WORKSPACE_ROOT") --remote-debugging-port=$CDP_PORT --no-sandbox --user-data-dir=$(quote_systemd "$AG_USER_DATA_DIR") --disable-workspace-trust
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF

cat > "$SYSTEMD_DIR/${BOT_SERVICE}.service" <<EOF
[Unit]
Description=Telegram bridge for Antigravity Server Control
After=${IDE_SERVICE}.service network-online.target
Wants=network-online.target
Requires=${IDE_SERVICE}.service

[Service]
Type=simple
WorkingDirectory=$BOT_DIR
ExecStart=$(quote_systemd "$NODE_BIN") $(quote_systemd "$BOT_DIR/index.js")
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF

info "Reloading user services..."
systemctl --user daemon-reload
systemctl --user enable "${XVFB_SERVICE}.service" "${IDE_SERVICE}.service" "${BOT_SERVICE}.service" >/dev/null

echo
warn "Before starting the bot, edit $ENV_FILE and set BOT_TOKEN plus AUTHORIZED_CHAT_ID if you have not done that yet."
echo "Start services:"
echo "  systemctl --user start ${XVFB_SERVICE} ${IDE_SERVICE} ${BOT_SERVICE}"
echo
echo "Follow logs:"
echo "  journalctl --user -u ${BOT_SERVICE} -f"
echo
echo "Sign-in helper:"
echo "  npm run auth:url"
echo
echo "Smoke test:"
echo "  npm run smoke"
echo
ok "Setup finished."
