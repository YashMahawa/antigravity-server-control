#!/bin/bash
# Antigravity Server Control — Setup Script
# Generates and installs systemd user services for:
#   1. Xvfb (virtual display)
#   2. Antigravity IDE (headless, locked to a single workspace folder)
#   3. Telegram bot
#
# Run with: bash setup.sh

set -e
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
info()  { echo -e "${CYAN}[INFO]${NC}  $1"; }
ok()    { echo -e "${GREEN}[OK]${NC}    $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC}  $1"; }
error() { echo -e "${RED}[ERROR]${NC} $1"; exit 1; }

echo ""
echo "════════════════════════════════════════════════"
echo "   🛰  Antigravity Server Control — Setup"
echo "════════════════════════════════════════════════"
echo ""

# ── Detect paths ──────────────────────────────────────────────────────────────
BOT_DIR="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="$(which node 2>/dev/null || error 'node not found in PATH. Install Node.js 18+.')"
AG_BIN="$(which antigravity 2>/dev/null || echo '')"
SYSTEMD_DIR="$HOME/.config/systemd/user"
mkdir -p "$SYSTEMD_DIR"

info "Bot directory : $BOT_DIR"
info "Node.js       : $NODE_BIN"

# ── Ask for workspace folder ───────────────────────────────────────────────────
echo ""
echo -e "${YELLOW}━━━ Workspace Isolation ━━━${NC}"
echo "Antigravity will be locked to open ONLY this folder."
echo "This prevents the AI from accessing other users' data on the server."
echo ""
read -rp "Enter the absolute path of your workspace folder: " WORKSPACE_PATH

# Validate
if [[ -z "$WORKSPACE_PATH" ]]; then error "Workspace path cannot be empty."; fi
if [[ ! "$WORKSPACE_PATH" = /* ]]; then error "Path must be absolute (start with /)."; fi
if [[ ! -d "$WORKSPACE_PATH" ]]; then
    warn "Directory '$WORKSPACE_PATH' does not exist yet. It will be created."
    mkdir -p "$WORKSPACE_PATH"
fi
ok "Workspace locked to: $WORKSPACE_PATH"

# ── Ask for CDP port ───────────────────────────────────────────────────────────
echo ""
read -rp "CDP Debug Port [default: 7800]: " CDP_PORT_INPUT
CDP_PORT="${CDP_PORT_INPUT:-7800}"
DISPLAY_NUM=":90"  # Use :90 to avoid collision with other users

# ── Check for Antigravity ─────────────────────────────────────────────────────
echo ""
if [[ -z "$AG_BIN" ]]; then
    warn "Antigravity binary not found in PATH."
    read -rp "Enter full path to the Antigravity executable: " AG_BIN
    if [[ ! -x "$AG_BIN" ]]; then error "Antigravity not found or not executable at: $AG_BIN"; fi
fi
ok "Antigravity: $AG_BIN"

# ── Check for .env ─────────────────────────────────────────────────────────────
echo ""
if [[ ! -f "$BOT_DIR/.env" ]]; then
    if [[ -f "$BOT_DIR/.env.example" ]]; then
        cp "$BOT_DIR/.env.example" "$BOT_DIR/.env"
        warn ".env not found. Created from template. Please edit it now:"
        echo "  nano $BOT_DIR/.env"
        echo ""
        read -rp "Press ENTER after you have filled in BOT_TOKEN and AUTHORIZED_CHAT_ID... "
    else
        error ".env file not found. Create it with your BOT_TOKEN and AUTHORIZED_CHAT_ID."
    fi
fi

# Inject AUTHORIZED_WORKSPACE_ROOT into .env so the bot validates /open commands
if grep -q "AUTHORIZED_WORKSPACE_ROOT" "$BOT_DIR/.env"; then
    sed -i "s|AUTHORIZED_WORKSPACE_ROOT=.*|AUTHORIZED_WORKSPACE_ROOT=$WORKSPACE_PATH|" "$BOT_DIR/.env"
else
    echo "AUTHORIZED_WORKSPACE_ROOT=$WORKSPACE_PATH" >> "$BOT_DIR/.env"
fi
if grep -q "CDP_PORT" "$BOT_DIR/.env"; then
    sed -i "s|CDP_PORT=.*|CDP_PORT=$CDP_PORT|" "$BOT_DIR/.env"
else
    echo "CDP_PORT=$CDP_PORT" >> "$BOT_DIR/.env"
fi
ok ".env configured with workspace root and CDP port."

# ── Write service: xvfb ───────────────────────────────────────────────────────
cat > "$SYSTEMD_DIR/ag-xvfb.service" << EOF
[Unit]
Description=Xvfb Virtual Display for Antigravity
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/Xvfb ${DISPLAY_NUM} -ac -screen 0 1920x1080x24
Restart=on-failure
RestartSec=3s

[Install]
WantedBy=default.target
EOF
ok "Service written: ag-xvfb.service"

# ── Write service: antigravity IDE (locked to workspace) ──────────────────────
cat > "$SYSTEMD_DIR/ag-ide.service" << EOF
[Unit]
Description=Antigravity IDE (Headless, CDP)
After=ag-xvfb.service
Requires=ag-xvfb.service

[Service]
Type=simple
Environment=DISPLAY=${DISPLAY_NUM}
# Launch with explicit workspace folder so the IDE is locked to it at startup.
# --no-sandbox is required in headless/container environments.
# --disable-extensions prevents unrelated extensions from running.
ExecStart=${AG_BIN} "${WORKSPACE_PATH}" --remote-debugging-port=${CDP_PORT} --no-sandbox --disable-extensions --disable-workspace-trust
Restart=on-failure
RestartSec=5s

[Install]
WantedBy=default.target
EOF
ok "Service written: ag-ide.service (locked to $WORKSPACE_PATH)"

# ── Write service: telegram bot ───────────────────────────────────────────────
cat > "$SYSTEMD_DIR/ag-bot.service" << EOF
[Unit]
Description=Antigravity Server Control Telegram Bot
After=ag-ide.service ag-xvfb.service network-online.target
Wants=network-online.target
Requires=ag-ide.service

[Service]
Type=simple
WorkingDirectory=${BOT_DIR}
ExecStart=${NODE_BIN} ${BOT_DIR}/index.js
Restart=on-failure
RestartSec=5s
# Give the IDE time to fully load before the bot tries to connect
ExecStartPre=/bin/sleep 8

[Install]
WantedBy=default.target
EOF
ok "Service written: ag-bot.service"

# ── Enable & start all services ───────────────────────────────────────────────
echo ""
info "Enabling and starting services..."
systemctl --user daemon-reload
systemctl --user enable ag-xvfb.service ag-ide.service ag-bot.service
systemctl --user start ag-xvfb.service

info "Waiting for Xvfb to start..."
sleep 2

systemctl --user start ag-ide.service
info "Waiting for Antigravity to load (15s)..."
sleep 15

systemctl --user start ag-bot.service

echo ""
echo "════════════════════════════════════════════════"
ok "All services started!"
echo ""
echo "Monitor the bot with:  journalctl --user -u ag-bot.service -f"
echo "Monitor the IDE with:  journalctl --user -u ag-ide.service -f"
echo "Stop everything with:  systemctl --user stop ag-bot ag-ide ag-xvfb"
echo "════════════════════════════════════════════════"
echo ""
echo -e "${GREEN}✅ Done! Check your Telegram for the startup message.${NC}"
