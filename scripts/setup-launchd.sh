#!/usr/bin/env bash
# Manage the cc-sessions launchd LaunchAgent on macOS.
#
# Usage:
#   scripts/setup-launchd.sh install [port]
#   scripts/setup-launchd.sh uninstall
#   scripts/setup-launchd.sh status
#   scripts/setup-launchd.sh restart
#
# Reads CC_SESSIONS_PORT from env or uses the first arg or default 8787.

set -euo pipefail

LABEL="com.wechat-claude.cc-sessions"
PLIST_PATH="$HOME/Library/LaunchAgents/${LABEL}.plist"
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || { echo "node not found in PATH" >&2; exit 1; }

# Port: from CC_SESSIONS_PORT env or from $2 (after the subcommand) or default 8787
if [[ -n "${CC_SESSIONS_PORT:-}" ]]; then
  PORT="$CC_SESSIONS_PORT"
elif [[ "${2:-}" =~ ^[0-9]+$ ]]; then
  PORT="$2"
else
  PORT=8787
fi
LOG_DIR="$HOME/.wechat-claude/logs"
STDOUT_LOG="$LOG_DIR/cc-sessions.stdout.log"
STDERR_LOG="$LOG_DIR/cc-sessions.stderr.log"

mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"

generate_plist() {
  cat > "$PLIST_PATH" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>

  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${REPO_ROOT}/dist/index.js</string>
  </array>

  <key>WorkingDirectory</key>
  <string>${REPO_ROOT}</string>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>NODE_ENV</key>
    <string>production</string>
    <key>CC_SESSIONS_PORT</key>
    <string>${PORT}</string>
    <key>CC_SESSIONS_HOST</key>
    <string>127.0.0.1</string>
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
    <key>Crashed</key>
    <true/>
  </dict>

  <key>ThrottleInterval</key>
  <integer>10</integer>

  <key>StandardOutPath</key>
  <string>${STDOUT_LOG}</string>

  <key>StandardErrorPath</key>
  <string>${STDERR_LOG}</string>

  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
PLIST
}

install() {
  if [[ ! -f "$REPO_ROOT/dist/index.js" ]]; then
    echo "dist/index.js not found — run 'npm run build' first" >&2
    exit 1
  fi

  if launchctl list 2>/dev/null | grep -q "$LABEL"; then
    echo "Service already loaded. Uninstall first or use 'restart'." >&2
    exit 1
  fi

  generate_plist
  launchctl load "$PLIST_PATH"
  echo "Installed $LABEL"
  echo "  plist: $PLIST_PATH"
  echo "  port:  $PORT"
  echo "  logs:  $STDOUT_LOG / $STDERR_LOG"
  echo "Use '$0 status' to verify."
}

uninstall() {
  if launchctl list 2>/dev/null | grep -q "$LABEL"; then
    launchctl unload "$PLIST_PATH" 2>/dev/null || true
    echo "Unloaded $LABEL"
  else
    echo "Service not loaded."
  fi
  rm -f "$PLIST_PATH"
  echo "Removed plist $PLIST_PATH"
}

status() {
  if launchctl list 2>/dev/null | grep -q "$LABEL"; then
    echo "loaded"
    launchctl list | grep "$LABEL" || true
  else
    echo "not loaded"
  fi
  if [[ -f "$PLIST_PATH" ]]; then
    echo "plist: $PLIST_PATH"
  else
    echo "plist: (missing)"
  fi
  if curl -sf "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    echo "healthz: ok"
    curl -s "http://127.0.0.1:${PORT}/healthz" | python3 -m json.tool 2>/dev/null || true
  else
    echo "healthz: unreachable on port $PORT"
  fi
}

restart() {
  if launchctl list 2>/dev/null | grep -q "$LABEL"; then
    launchctl unload "$PLIST_PATH" 2>/dev/null || true
  fi
  generate_plist
  launchctl load "$PLIST_PATH"
  echo "Restarted $LABEL"
}

case "${1:-}" in
  install) install ;;
  uninstall) uninstall ;;
  status) status ;;
  restart) restart ;;
  ""|-h|--help|help)
    cat <<USAGE
Usage: $0 <command> [port]

Commands:
  install [port]   Generate plist and load the LaunchAgent (default port 8787)
  uninstall        Unload and remove the plist
  status           Show load state, plist path, and /healthz check
  restart          Regenerate plist and reload

Port argument must come AFTER the subcommand, e.g.:
  $0 install 9000
USAGE
    ;;
  *) echo "Unknown command: $1" >&2; exit 1 ;;
esac
